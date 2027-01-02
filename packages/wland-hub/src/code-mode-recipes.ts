/**
 * Progressive Discovery App Recipes & Tool Use Examples for Hi0 Code Mode.
 *
 * Inspired by Cloudflare Code Mode `search` and Anthropic Tool Use Examples:
 * Never bloat upfront MCP prompts with per-app guides — return concise,
 * immediately runnable Python/JS recipes on demand when `hi0_search(query)` matches.
 */

export interface CodeModeRecipe {
  id: string;
  title: string;
  keywords: readonly string[];
  summary: string;
  language: 'python' | 'javascript';
  example: string;
}

const CODE_MODE_RECIPES: readonly CodeModeRecipe[] = [
  {
    id: 'spreadsheet_calc',
    title: 'Spreadsheets & Financial Models (LibreOffice Calc + openpyxl)',
    keywords: ['calc', 'excel', 'xlsx', 'spreadsheet', 'table', 'chart', 'formula', 'model', 'csv', '表格', '财务', '模型', '收入', '图表'],
    summary:
      'NEVER build spreadsheets cell-by-cell with mouse clicks. Generate the full styled .xlsx with real Excel formulas and embedded charts in Python (preinstalled openpyxl) in 1s, install `libreoffice-calc` via `sudo apt-get` if needed to showcase on stage, and call hi0.deliver(path, title).',
    language: 'python',
    example: `import os
import openpyxl
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Font, PatternFill, Alignment

hi0.phase("Build financial model & chart")
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Revenue"
ws.append(["Channel", "Q1", "Q2", "Q3", "Q4", "Total"])
rows = [
    ["Direct", 120000, 145000, 178000, 210000],
    ["Partner", 85000, 96000, 118000, 142000],
]
for idx, r in enumerate(rows, start=2):
    ws.append(r + [f"=SUM(B{idx}:E{idx})"])

# Style header & number formats
for cell in ws[1]:
    cell.font = Font(bold=True, color="FFFFFF")
    cell.fill = PatternFill("solid", fgColor="1868C4")
    cell.alignment = Alignment(horizontal="center")

chart = BarChart()
chart.title = "Quarterly Revenue"
chart.add_data(Reference(ws, min_col=2, max_col=5, min_row=1, max_row=len(rows) + 1), titles_from_data=True)
chart.set_categories(Reference(ws, min_col=1, min_row=2, max_row=len(rows) + 1))
ws.add_chart(chart, "H2")

out = hi0.out_path("channel_model.xlsx")
wb.save(out)

hi0.phase("Open workbook in LibreOffice Calc")
hi0.app.launch("libreoffice-calc", args=[out], layout="maximize")
hi0.deliver(out, "SaaS Channel Revenue Model")
hi0.result({"file": out, "rows": len(rows)})`,
  },
  {
    id: 'webpage_interactive',
    title: 'Interactive Webpages, React/TSX Apps & Dashboards (hi0_artifact_publish + /__hi0_libs/)',
    keywords: ['html', 'web', 'webpage', 'dashboard', 'page', 'site', 'interactive', 'canvas', '3d', 'three', 'react', 'tsx', 'artifact', '网页', '交互', '页面', '星球', '演示', '应用'],
    summary:
      'Prefer `hi0_artifact_publish` directly (no container script needed!) with offline libraries under `/__hi0_libs/` (react.js, react-dom.js, jsx.js, tailwind.js, lucide.js, recharts.js, chart.js, d3.js, three.js, mermaid.js, katex.js, marked.js, fonts.css) and optional `capabilities: { db: {}, assets: {}, sample: {}, downloads: true, backend: { entry: "server.py", runtime: "python" } }`, then verify with `hi0_artifact_check`.',
    language: 'python',
    example: `# For static workspace files you can also write HTML referencing /__hi0_libs/*:
out = hi0.out_path("demo/index.html")
with open(out, "w", encoding="utf-8") as f:
    f.write("""<!doctype html><html><head>
<meta charset="utf-8"><title>Interactive Demo</title>
<link rel="stylesheet" href="/__hi0_libs/fonts.css">
<script src="/__hi0_libs/tailwind.js"></script>
<script src="/__hi0_libs/chart.js"></script>
</head><body class="p-6"><h1>Interactive Demo</h1></body></html>""")
hi0.deliver(out, "Interactive Demo Page")
hi0.result({"file": out})`,
  },
  {
    id: 'document_pdf_report',
    title: 'Reports, Markdown & PDF Export (Markdown / python-docx / LibreOffice)',
    keywords: ['report', 'pdf', 'docx', 'word', 'writer', 'markdown', 'doc', 'document', '报告', '文档', '调研', '总结'],
    summary:
      'Generate structured Markdown, HTML->PDF, or python-docx directly in Python, convert via `soffice --headless --convert-to pdf` if needed, then publish ONLY the final report file via hi0.deliver(path, title).',
    language: 'python',
    example: `import os
hi0.phase("Write analysis report")
out = hi0.out_path("q3_report.md")
with open(out, "w", encoding="utf-8") as f:
    f.write("# Q3 Market Report\\n\\n## Key Findings\\n- Finding 1\\n")
hi0.deliver(out, "Q3 Market Report")
hi0.result({"file": out})`,
  },
  {
    id: 'charts_images_svg',
    title: 'Charts, Posters & Vector Diagrams (matplotlib / Pillow / SVG / Inkscape)',
    keywords: ['image', 'png', 'svg', 'diagram', 'poster', 'chart', 'plot', 'gimp', 'inkscape', 'pillow', 'matplotlib', '画图', '海报', '架构图', '图片'],
    summary:
      'Render crisp charts via matplotlib (install with `uv` or `sudo apt-get` if missing), raster edits via Pillow, or clean SVG architecture diagrams directly in Python (optionally installing & opening in Inkscape/GIMP for stage preview), then call hi0.deliver(path, title).',
    language: 'python',
    example: `import os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

hi0.phase("Generate data chart")
fig, ax = plt.subplots(figsize=(8, 4.5), dpi=180)
ax.bar(["Q1", "Q2", "Q3", "Q4"], [120, 155, 198, 260], color="#1868C4")
ax.set_title("Quarterly Growth")
out = hi0.out_path("growth_chart.png")
fig.savefig(out, bbox_inches="tight")
hi0.deliver(out, "Quarterly Growth Chart")
hi0.result({"file": out})`,
  },
  {
    id: 'install_apps_packages',
    title: 'Install Linux Apps & Python Packages on Demand (sudo apt + uv)',
    keywords: ['install', 'apt', 'sudo', 'uv', 'pip', 'package', 'gimp', 'inkscape', 'libreoffice', 'ffmpeg', 'pandoc', 'vscode', 'deb', '安装', '软件', '依赖', '工具'],
    summary:
      'The container ships minimal (`foot` terminal + Host GPU Browser + `uv` + passwordless capability-locked `sudo`). Install any CLI tool, Python package (`uv`), or Wayland-native GUI app (`sudo apt-get update && sudo apt-get install -y ...`, or `.deb`/tarball + `hi0-app register`) on demand — newly installed `.desktop` apps are auto-discovered and immediately launchable via `hi0.app.launch(...)`. Avoid X11-only GUI apps (no XWayland).',
    language: 'python',
    example: `import shutil, subprocess

hi0.phase("Install Inkscape & Python helpers")
if not shutil.which("inkscape"):
    subprocess.run(
        ["sudo", "apt-get", "update"],
        check=True,
    )
    subprocess.run(
        ["sudo", "apt-get", "install", "-y", "--no-install-recommends", "inkscape"],
        check=True,
    )
# Install Python packages quickly with preinstalled uv (UV_BREAK_SYSTEM_PACKAGES=1 is preconfigured):
# subprocess.run(["uv", "pip", "install", "--system", "--break-system-packages", "matplotlib", "pillow"], check=True)

# Newly installed Wayland-native .desktop apps are auto-discovered immediately:
hi0.app.launch("inkscape", layout="maximize")
hi0.result({"installed": "inkscape"})`,
  },
  {
    id: 'deploy_run_project',
    title: 'Deploy & Preview Projects Inside Hi0 (Isolated Local Preview + External CLI OAuth)',
    keywords: [
      'deploy',
      'deployment',
      'github',
      'repo',
      'repository',
      'preview',
      'server',
      'dev',
      'localhost',
      'oauth',
      'port',
      'sandbox',
      'run',
      'web',
      '部署',
      '仓库',
      '预览',
      '上线',
      '试跑',
      '本地',
      '服务',
    ],
    summary:
      'When a user asks to deploy a project without specifying where, briefly offer plain-language options: (1) local isolated preview inside Hi0 first (zero account, `<name>.devport.localhost`, zero host pollution), or (2) publish to an external host/platform suited to the stack. For local preview: clone into `/workspace/apps/<name>`, check stack & `.env.example` (ask for required secrets rather than crashing), start the server on a free port (avoid 48080/48081/9222-9299), call `hi0.app.expose(name, port)` for a named `http://<name>.devport.localhost:<hubPort>` URL (HTTP + WS/HMR), open it in Chromium, and self-verify with `hi0.ui.console(level="error")` + `hi0.ui.network(failed_only=True)` + `includeScreenshot=True`. For ANY external deploy CLI inside Hi0: (a) container has no Docker daemon, no systemd, and no FUSE — run services/tools as foreground/background processes (no Docker-in-Docker, systemd units, or .AppImage); (b) if a CLI uses browser OAuth redirecting to `http://localhost:<port>/...`, call `hi0.app.allow_oauth_callback(port)` before launching the auth URL in Chromium + `human_takeover(kind="login")` so the redirect safely tunnels into container `127.0.0.1:<port>` without exposing host loopback; (c) respect `networkEgress` (`all` permits public HTTPS + public SSH while blocking private LAN; `allowlist` permits allowlisted HTTP/HTTPS domains only).',
    language: 'python',
    example: `import os, subprocess, time

hi0.phase("Clone and inspect repository")
app_dir = "/workspace/apps/demo-app"
os.makedirs("/workspace/apps", exist_ok=True)
if not os.path.exists(app_dir):
    subprocess.run(["git", "clone", "--depth", "1", "https://github.com/org/repo.git", app_dir], check=True)

# 1. Start the app server in background on a free port (avoid 48080, 48081, 9222-9299)
hi0.phase("Start isolated server and expose preview URL")
log_file = open("/tmp/demo-app.log", "wb")
proc = subprocess.Popen(["python3", "-m", "http.server", "5173", "--bind", "127.0.0.1"], cwd=app_dir, stdout=log_file, stderr=log_file)
time.sleep(1.0)

exposed = hi0.app.expose("demo-app", 5173)  # -> {"url": "http://demo-app.devport.localhost:<hubPort>", ...}
preview_url = exposed["url"]

# 2. Open in Hi0 Host GPU Browser and verify console + network + visual output
hi0.phase("Verify live preview in browser")
hi0.app.launch("chromium", args=[preview_url], layout="maximize")
hi0.ui.wait(1500)
errors = hi0.ui.console(level="error")
failed_net = hi0.ui.network(failed_only=True)

# 3. If deploying externally via a CLI that needs browser OAuth on http://localhost:<cb_port>:
# hi0.app.allow_oauth_callback(8976, ttl_sec=300)
# hi0.app.launch("chromium", args=[oauth_authorize_url], layout="maximize")
# -> then call human_takeover(reason="Sign in to authorize deployment", kind="login", app="chromium")
# -> callback redirects to http://localhost:8976/... and tunnels cleanly into the container!

hi0.result({
    "previewUrl": preview_url,
    "pid": proc.pid,
    "consoleErrors": errors.get("entries", []),
    "failedRequests": failed_net.get("entries", []),
})`,
  },
  {
    id: 'gui_loop_automation',
    title: 'Multi-Step GUI & Browser Automation with Verified Observation Loops',
    keywords: ['browser', 'chromium', 'gui', 'click', 'form', 'scrape', 'loop', 'filter', 'observe', 'dom', 'canvas', 'eval', 'multi-source', 'parallel', '点击', '抓取', '表单', '批量'],
    summary:
      'Use Python (`language="python"`, always preinstalled) to run continuous observe -> act -> verify loops inside ONE hi0_execute script. For browser/<canvas> pages, read live DOM, `localStorage`, JS state, or `<canvas>` pixels in 1ms via `hi0.ui.eval(js_expr)` (never write custom Python PNG/JPEG decoders!). Check `hi0.ui.observe(...)` for modals, save helper solvers >60 lines to `/workspace/*.py` via `write_file` + `edit_file` rather than regenerating giant inline `code` strings, and pass `includeScreenshot=True` on completion.',
    language: 'python',
    example: `hi0.phase("Open page and inspect interactive elements")
hi0.app.launch("https://example.com", layout="maximize")
hi0.ui.wait(800)

# Read live DOM / localStorage / <canvas> state directly over CDP in 1ms:
page_meta = hi0.ui.eval("({ title: document.title, storageKeys: Object.keys(localStorage) })")

obs = hi0.ui.observe(app="chromium", maxNodes=120)
nodes = obs.get("nodes", []) if isinstance(obs, dict) else []
links = [
    {"ref": n.get("ref"), "name": (n.get("name") or "").strip()}
    for n in nodes
    if n.get("role") == "link" and (n.get("name") or "").strip()
][:10]
hi0.result({"page": page_meta, "count": len(links), "links": links})`,
  },
  {
    id: 'desktop_intelligent_ui',
    title: 'Grow Live Desktop Widgets & Intelligent UI Cards (hi0.desktop)',
    keywords: [
      'desktop',
      'widget',
      'widgets',
      'ricing',
      'pin',
      'monitor',
      'telemetry',
      'intelligent-ui',
      'hi0-ui',
      '桌面',
      '组件',
      '小组件',
      '监控',
      '卡片',
    ],
    summary:
      'Grow, update, or clear persistent interactive desktop widgets on the host wallpaper stage directly from Python inside `hi0_execute` via `hi0.desktop.pin_ui(...)`, `hi0.desktop.pin_widget(...)`, `hi0.desktop.list()`, `hi0.desktop.remove(id)`, and `hi0.desktop.clear()`.',
    language: 'python',
    example: `import os

load_1m = round(os.getloadavg()[0], 2)
hi0.desktop.pin_ui(
    "linux-monitor",
    {
        "title": "Hi0 Sandbox Monitor",
        "badge": "LIVE",
        "root": {
            "type": "stack",
            "gap": "sm",
            "children": [
                {"type": "metric", "label": "1m Load Avg", "value": load_1m, "tone": "info"},
                {"type": "slider", "stateKey": "workers", "label": "Worker Pool", "min": 1, "max": 16, "defaultValue": 4},
                {"type": "metric", "label": "Throughput", "expression": "workers * 125", "unit": "req/s", "tone": "success"},
            ],
        },
    },
    slot="top-right",
    tone="auto",
)
hi0.result(hi0.desktop.list())`,
  },
  {
    id: 'desktop_theme_and_icons',
    title: 'Customize Desktop App Icons, Icon Packs & Shell Theme (/workspace/.desktop)',
    keywords: [
      'icon',
      'icons',
      'icon-theme',
      'papirus',
      'theme',
      'gtk',
      'dock',
      'ricing',
      'desktop',
      '图标',
      '图标包',
      '换图标',
      '主题',
      '换肤',
    ],
    summary:
      'Live-replace individual Dock/Launcher/folder icons by writing `<appId>.svg` (or `.png`/`.webp`) into `/workspace/.desktop/icons/` (50ms instant hot-reload), or install a full Freedesktop icon pack into `/workspace/.desktop/icon-themes/<PackName>/` (or `~/.local/share/icons/<PackName>/`) and set `containerSync.iconTheme` in `/workspace/.desktop/themes/<active>/theme.json` to switch both GTK/Thunar and the Dock live.',
    language: 'python',
    example: `import json, pathlib

desktop = pathlib.Path("/workspace/.desktop")
# 1) Single-icon live override (e.g. chromium, foot, files, thunar, folder, or any appId):
(desktop / "icons").mkdir(parents=True, exist_ok=True)
(desktop / "icons" / "foot.svg").write_text(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">'
    '<rect x="4" y="4" width="40" height="40" rx="10" fill="#2e3440"/>'
    '<path d="M14 17l7 7-7 7M24 31h10" stroke="#88c0d0" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
    '</svg>',
    encoding="utf-8",
)

# 2) Or switch full Linux icon pack unpacked under /workspace/.desktop/icon-themes/<PackName>:
active = json.loads((desktop / "active.json").read_text(encoding="utf-8")).get("theme", "nordic-dark")
theme_file = desktop / "themes" / active / "theme.json"
theme_cfg = json.loads(theme_file.read_text(encoding="utf-8"))
# theme_cfg.setdefault("containerSync", {})["iconTheme"] = "MyCustomPack"
# theme_file.write_text(json.dumps(theme_cfg, indent=2) + "\\n", encoding="utf-8")
hi0.result({"activeTheme": active, "customIcons": [p.name for p in (desktop / "icons").iterdir()]})`,
  },
];

export function searchCodeModeRecipes(
  query?: string,
  limit = 3,
): CodeModeRecipe[] {
  const pool = CODE_MODE_RECIPES;
  const q = (query ?? '').trim().toLowerCase();
  if (!q) {
    return pool.slice(0, Math.min(limit, 2));
  }
  const tokens = q.split(/[\s,./_-]+/).filter(Boolean);
  const scored = pool.map((recipe) => {
    let score = 0;
    const hay = `${recipe.id} ${recipe.title} ${recipe.summary} ${recipe.keywords.join(' ')}`.toLowerCase();
    if (hay.includes(q)) score += 6;
    for (const tok of tokens) {
      if (recipe.keywords.some((kw) => kw.toLowerCase() === tok)) score += 5;
      else if (recipe.keywords.some((kw) => kw.toLowerCase().includes(tok) || tok.includes(kw.toLowerCase()))) score += 3;
      else if (hay.includes(tok)) score += 1;
    }
    return { recipe, score };
  });

  const hits = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.recipe);

  return hits.length > 0 ? hits : pool.slice(0, 1);
}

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

export const CODE_MODE_RECIPES: readonly CodeModeRecipe[] = [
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

out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "channel_model.xlsx")
wb.save(out)

hi0.phase("Open workbook in LibreOffice Calc")
hi0.app.launch("libreoffice-calc", args=[out], layout="maximize")
hi0.deliver(out, "SaaS Channel Revenue Model")
hi0.result({"file": out, "rows": len(rows)})`,
  },
  {
    id: 'webpage_interactive',
    title: 'Interactive Webpages & Dashboards (Single-File HTML + Chromium)',
    keywords: ['html', 'web', 'webpage', 'dashboard', 'page', 'site', 'interactive', 'canvas', '3d', 'three', '网页', '交互', '页面', '星球', '演示'],
    summary:
      'Write a clean self-contained HTML file (inline CSS/JS or CDN), launch it in Chromium on stage to verify, and publish ONLY the final index.html via hi0.deliver(path, title) — never declare separate .css/.js or debug screenshots.',
    language: 'python',
    example: `import os
hi0.phase("Build interactive webpage")
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out/demo"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "index.html")
with open(out, "w", encoding="utf-8") as f:
    f.write("<!doctype html><html><body><h1>Interactive Demo</h1></body></html>")

hi0.phase("Preview page in Chromium")
hi0.app.launch("chromium", args=[f"file://{out}"], layout="maximize")
hi0.deliver(out, "Interactive Demo Page")
hi0.result({"url": f"file://{out}"})`,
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
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "q3_report.md")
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
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "growth_chart.png")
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
# Install Python packages quickly with preinstalled uv:
# subprocess.run(["uv", "pip", "install", "--system", "matplotlib", "pillow"], check=True)

# Newly installed Wayland-native .desktop apps are auto-discovered immediately:
hi0.app.launch("inkscape", layout="maximize")
hi0.result({"installed": "inkscape"})`,
  },
  {
    id: 'gui_loop_batch',
    title: 'Multi-Step GUI & Browser Automation with Local Control Flow',
    keywords: ['browser', 'chromium', 'gui', 'click', 'form', 'scrape', 'loop', 'filter', 'observe', 'dom', '点击', '抓取', '表单', '批量'],
    summary:
      'Run observe -> filter -> conditional click/fill loops inside ONE hi0_execute script so large DOM/AT-SPI trees stay in the container and zero extra LLM round-trips are wasted.',
    language: 'javascript',
    example: `await hi0.phase("Scrape and filter page items");
await hi0.app.launch("https://example.com", { layout: "maximize" });
await hi0.ui.wait(800);
const obs = await hi0.ui.observe({ app: "chromium", maxNodes: 120 });
const links = (obs?.nodes || [])
  .filter((n) => n.role === "link" && n.name)
  .slice(0, 10)
  .map((n) => ({ ref: n.ref, name: n.name }));
return { count: links.length, links };`,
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

/**
 * Progressive Discovery App Recipes & Tool Use Examples for Hi0 Code Mode.
 *
 * Inspired by Cloudflare Code Mode `search` and Anthropic Tool Use Examples:
 * Never bloat upfront MCP prompts with per-app guides — return concise,
 * immediately runnable Python/JS recipes on demand when `hi0_search(query)` matches.
 */

import { isStudioAppsEnabled } from './mcp-present.js';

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
    id: 'deliverable_studio',
    title: 'Deliverable Studio (Hi0 Studio Kit Grammar + Free Stage + Real Container Software)',
    keywords: [
      'studio',
      'kit',
      'hybrid',
      'present',
      'interactive',
      'app',
      'poster',
      '3d',
      'blender',
      'cad',
      'stl',
      'glb',
      'photo',
      'color',
      'grade',
      'gimp',
      'ffmpeg',
      'audio',
      'video',
      'dashboard',
      'financial',
      'runway',
      'forecast',
      'scenario',
      'workbench',
      '海报',
      '建模',
      '调色',
      '修图',
      '财务',
      '预测',
      '工作台',
      '工作室',
      '交互',
      '微调',
      '验收',
    ],
    summary:
      'Turn ANY deliverable into an instant inline **Studio App** in the conversation. Use the built-in offline **Hi0 Studio Kit** (`./__hi0/studio.css` + `./__hi0/studio.js`) for a consistent Quick Look layout (Left: clean matte Stage supporting `stageMode: "canvas"` artboard for bounded deliverables like posters/photos/SVGs/slides OR `stageMode: "bleed"` edge-to-edge viewport for 3D/WebGL/charts/video; Right: 3–6 standardized controls via `window.hi0.kit.mount` — `segmented`, `slider`, `swatches`, `toggle`, `select`, `metrics`, with automatic 50-step Undo/Redo `⌘Z`/`⇧⌘Z`; Bottom-right: one unmistakable Primary Export CTA + 1-line status). Keep the UI ultra-clean: omit duplicate headers/captions/Reset buttons, keep `stageView` transitions smooth in-place (never force a disruptive `stageView` jump or reset control state), and run heavy >1s exports/renders asynchronously via background jobs + status polling so the Studio stays responsive. Back it with real container software (Blender 5.1 at /opt/hi0-apps/opt/blender/blender, FFmpeg, GIMP, Inkscape, LibreOffice, Python) via `hi0.studio.serve_http(name, port, script_code)`, then pass `app={"port": port, "path": "/", "scriptPath": res["scriptPath"]}` to `hi0_present` so Scale-to-Zero idle sleep + 0.3s Click-to-Wake work automatically. Hi0 injects `window.hi0` (`revealFile`, `askAI`, `sendMessage`, `openDesktopApp`, `switchToDesktop`, `theme`, `onThemeChange`). Note for Blender 5.1 ARM64: keep `bpy` single-threaded (`HTTPServer`), place `BEVEL`/`SOLIDIFY` before `EDGE_SPLIT`, and set `scene.cycles.use_denoising = False`.',
    language: 'python',
    example: `server_code = r'''#!/usr/bin/env python3
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

STATE = {"mode": "dark", "scale": 74, "accent": "#3B9EFF", "grid": True}
HTML = """<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="./__hi0/studio.css">
</head><body><div id="root"></div>
<script src="./__hi0/studio.js"></script>
<script>
const ui = window.hi0.kit.mount('#root', {
  stageMode: 'canvas', // 'canvas' for posters/images/SVGs/docs; 'bleed' for 3D/WebGL/charts/video
  stageViews: [{ value: '16:9', label: '16:9' }, { value: '4:5', label: '4:5' }],
  controls: [
    { id: 'mode', type: 'segmented', label: 'Theme', value: 'dark', options: [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Paper' }] },
    { id: 'scale', type: 'slider', label: 'Title Size', min: 40, max: 100, step: 1, value: 74, unit: 'px' },
    { id: 'accent', type: 'swatches', label: 'Accent', value: '#3B9EFF', options: ['#3B9EFF', '#7C5CFC', '#2DD4BF', '#F5A524'] },
    { id: 'grid', type: 'toggle', label: 'Show Grid', value: true },
  ],
  actions: [
    { id: 'export', label: 'Export PNG & SVG', primary: true },
  ],
  onChange(state) { renderStage(state); },
  // Switch view/aspect in-place smoothly without forcing a stageView jump or resetting user controls
  onStageView(ratio, state) { renderStage({ ...state, ratio }); },
  async onAction(id, state, api) {
    // For >1s heavy renders (Blender/FFmpeg/LibreOffice), enqueue an async background job and poll progress
    api.setBusy('export', true); api.setStatus('Exporting…');
    const r = await fetch('./api/export', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(state) }).then(x => x.json());
    api.setBusy('export', false);
    if (r.ok) { api.setStatus('Saved & revealed in Finder', 'ok'); window.hi0?.revealFile(r.path); }
    else { api.setStatus(r.error || 'Export failed', 'err'); }
  },
});
function renderStage(s) {
  ui.stageEl.innerHTML = '<div class="hi0-stage-frame" style="padding:32px 44px;font-size:' + (s.scale * 0.4) + 'px">Live deliverable</div>';
}
renderStage(ui.getState());
</script></body></html>"""

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, ct, body):
        raw = body.encode('utf-8') if isinstance(body, str) else body
        self.send_response(code); self.send_header('Content-Type', ct); self.send_header('Content-Length', str(len(raw))); self.end_headers(); self.wfile.write(raw)
    def do_GET(self):
        if self.path == '/health': self._send(200, 'application/json', '{"ok":true}')
        elif self.path in ('/', '/index.html'): self._send(200, 'text/html; charset=utf-8', HTML)
        else: self._send(404, 'text/plain', 'Not found')
    def do_POST(self):
        n = int(self.headers.get('Content-Length', '0') or 0)
        body = json.loads(self.rfile.read(n).decode('utf-8') or '{}')
        if self.path == '/api/export':
            STATE.update(body); out = '/workspace/out/deliverable.json'
            with open(out, 'w') as f: json.dump(STATE, f)
            self._send(200, 'application/json', json.dumps({'ok': True, 'path': out}))
        else: self._send(404, 'text/plain', 'Not found')

HTTPServer(('127.0.0.1', 8770), Handler).serve_forever()
'''

res = hi0.studio.serve_http("my-studio", port=8770, script_code=server_code)
hi0.result(res)
# Next tool call -> hi0_present(title="...", app={"port": 8770, "path": "/", "scriptPath": res["scriptPath"]}, imagePath="/workspace/out/preview.jpg", files=[...])`,
  },
  {
    id: 'spreadsheet_calc',
    title: 'Spreadsheets & Financial Models (LibreOffice Calc + openpyxl)',
    keywords: ['calc', 'excel', 'xlsx', 'spreadsheet', 'table', 'chart', 'formula', 'model', 'csv', '表格', '财务', '模型', '收入', '图表'],
    summary:
      'NEVER build spreadsheets cell-by-cell with mouse clicks. Generate the full styled .xlsx with real Excel formulas and embedded charts in Python (openpyxl) in 1s, launch it in libreoffice-calc to showcase on stage, and call hi0.deliver(path, title).',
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
      'Render crisp charts via matplotlib, raster edits via Pillow, or clean SVG architecture diagrams directly in Python (optionally opening in Inkscape/GIMP for stage preview), then call hi0.deliver(path, title).',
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
  options?: { enableStudioApps?: boolean },
): CodeModeRecipe[] {
  const pool = isStudioAppsEnabled(options?.enableStudioApps)
    ? CODE_MODE_RECIPES
    : CODE_MODE_RECIPES.filter((r) => r.id !== 'deliverable_studio');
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

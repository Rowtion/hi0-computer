# Hi0 Computer SDK & Recipes Reference

`hi0` is pre-imported in every `hi0_execute` run (`language: "python"` default, or `"javascript"`).

## Core `hi0` SDK

```python
# Milestones, deliverables, structured return
hi0.phase("Build revenue workbook")
out = hi0.out_path("revenue.xlsx")                            # resolves /host/<project> when mounted, else /workspace/out (JS: hi0.outPath)
hi0.deliver(out, "Q3 Revenue Model")
hi0.result({"file": out, "sheets": 2})

# Apps & windows
hi0.app.list()                                                # windows, installed apps, harnessRoots, devPorts
hi0.app.launch("chromium", args=["https://example.com"], layout="maximize")
hi0.app.launch("libreoffice-calc", args=[out], layout="maximize")
hi0.app.window("focus", app="chromium")                       # focus|close|minimize|maximize|bounds|navigate|list
hi0.app.window("bounds", app="vscode", layout="left")         # layout: maximize|left|right|center
hi0.app.expose("my-app", 5173)                                # named preview URL: http://my-app.hi0.localhost:<hubPort>
hi0.app.unexpose("my-app")                                    # remove named preview alias
hi0.app.allow_oauth_callback(8976, ttl_sec=300)               # tunnel Host Browser http://localhost:8976/* OAuth redirect into container (JS: allowOAuthCallback)
hi0.app.revoke_oauth_callback(8976)                           # revoke OAuth callback early (JS: revokeOAuthCallback)

# Semantic observation & GUI input (keep loops in code!)
snap = hi0.ui.snapshot(app="chromium", query="Sign in", max_nodes=80)  # compact line-oriented @e text snapshot (60%+ fewer tokens)
obs = hi0.ui.observe(app="chromium", query="Sign in", max_nodes=120)   # structured JSON nodes
hi0.ui.click("@e1s1n1", app="chromium")                                # @e ref from snapshot() or observe()
hi0.ui.click_text("Export", app="libreoffice-calc")                    # locate & click by visible label/text (JS: clickText)
hi0.ui.click(x=420, y=280, app="inkscape")                             # logical desktop coordinates
hi0.ui.fill("@e1s1n2", "hello@example.com", app="chromium")
hi0.ui.fill_label("Email", "hello@example.com", app="chromium")        # locate & fill by label (JS: fillLabel)
hi0.ui.type("Quarterly Summary", clear=True, submit=True, app="libreoffice-calc")
hi0.ui.act("press", key="Ctrl+s", app="vscode")
hi0.ui.act("batch", app="libreoffice-calc", steps=[
    {"action": "click", "x": 180, "y": 240},
    {"action": "type", "text": "=SUM(B2:B5)"},
    {"action": "press", "key": "Return"},
    {"action": "wait", "ms": 150},
])
hi0.ui.pointer("drag", x=120, y=180, endX=460, endY=320, app="inkscape")
hi0.ui.wait(400)                                                       # local sleep (0 RPC cost)
hi0.ui.wait(2000, settled=True)                                        # wait for UI frame settle
hi0.ui.console(level="error")                                          # live browser console errors & exceptions
hi0.ui.network(failed_only=True)                                       # live browser 4xx/5xx & failed requests
hi0.ui.dialogs()                                                       # auto-handled alert/confirm/prompt logs & policy

# Workspace & host files (or use standard Python open() / Node fs directly)
hi0.files.list("/workspace/out")
```

## Output Path Convention

```python
import os

# Prefer mounted host project folder when active; otherwise /workspace/out
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
```

## Fast Recipes

### 1. Spreadsheet -> LibreOffice Calc
Generate `.xlsx` with `openpyxl` (real formulas + native chart), save to `out_dir`, open via `hi0.app.launch("libreoffice-calc", args=[path], layout="maximize")`, then `hi0.deliver(path, title)` with `includeScreenshot: true`.

### 2. Interactive Webpage -> Chromium
Write a self-contained `index.html` (inline CSS/JS or CDN) to `out_dir`, launch via `hi0.app.launch("chromium", args=[f"file://{path}"], layout="maximize")` (or serve a multi-file app on a free port like `4173`), then `hi0.deliver(path, title)` with `includeScreenshot: true`.

### 3. Document / PDF Report
Build Markdown, HTML->PDF, or `.docx` (`python-docx`) in Python, optionally convert via `soffice --headless --convert-to pdf --outdir <out_dir> <file>`, open the final PDF/doc on stage if helpful, and publish only the final file via `hi0.deliver(path, title)`.

### 4. Side-by-Side IDE + Browser Debug Loop
```python
hi0.app.launch("vscode", args=["/workspace/project"], layout="left")
hi0.app.launch("chromium", args=["http://127.0.0.1:4173"], layout="right")
```

### 5. Deploy & Preview a GitHub Repo or Project
Call `hi0_search("deploy")` for the full Hi0 deployment playbook. Clone into `/workspace/apps/<name>`, start the server on a free port, call `hi0.app.expose(name, port)` to get `http://<name>.hi0.localhost:<hubPort>`, launch it in Chromium, and verify with `hi0.ui.console(level="error")` + `hi0.ui.network(failed_only=True)` + `includeScreenshot: true`. For external deploy CLIs needing browser OAuth on `http://localhost:<port>`, call `hi0.app.allow_oauth_callback(port)` before `human_takeover(kind="login")`.

## Troubleshooting & Skills CLI

When Hi0 Computer is unreachable or a client is not connected, install the skill via `skills.sh` or inspect/wire clients locally:

```bash
npx skills add Rowtion/hi0-computer   # Install this discovery skill via skills.sh
pnpm hi0 skills list                  # List version-matched skills bundled in this Hi0 runtime
pnpm hi0 skills get hi0-computer --full  # Print SKILL.md + SDK/recipes reference to stdout
pnpm hi0 doctor                       # Inspect Hub port, VM runtime, and detected MCP clients
pnpm hi0 init                         # Auto-configure detected MCP clients and install this skill
```

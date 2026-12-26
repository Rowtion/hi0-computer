---
name: hi0-computer
description: Drive the isolated Hi0 Computer Linux desktop via Code Mode MCP (hi0_search, hi0_execute, hi0_screenshot, human_takeover). Use when running desktop GUI apps (Chromium, VS Code, LibreOffice, Inkscape, GIMP), building and visually verifying files on stage, browsing or debugging web UIs visually, or handing off login/CAPTCHA/payment to a human.
---

# Hi0 Computer

This skill is a compact, version-drift-free discovery stub for **Hi0 Computer** (installable via `npx skills add Rowtion/hi0-computer` or `pnpm hi0 init`).

Always load live, version-matched capabilities directly from the running Hi0 runtime via `hi0_search` — or offline via `pnpm hi0 skills get hi0-computer --full` / [`references/sdk-and-recipes.md`](references/sdk-and-recipes.md).

## Workflow

1. **Orient dynamically once (`hi0_search`)**
   - Call `hi0_search` at task start to fetch the version-matched `hi0` SDK reference, topic code recipes, compact window snapshot (`@w1`, `@w2`, ...), installed apps, active `/host/<project>` mounts, `devPorts`, `networkEgress` policy (`all` | `allowlist` | `none`), and control state.
   - Pass a topic `query` (e.g. `"deploy"`, `"spreadsheet"`, `"webpage"`, `"pdf"`, `"chart"`, `"browser"`) and `declare: { action: "new_session" | "new_turn", sessionTitle, turnTitle }` in the user's language.
   - Only pass `workspacePath` when the task explicitly operates on files inside a host project directory; omit it for standalone web research, reports, charts, HTML digests, or deliverables in the Hi0 Space.
   - *Done when* you know the target mount/output path, relevant running windows, network egress mode, and applicable recipe.

2. **Code first, stage second (`hi0_execute`)**
   - Generate structured deliverables in one Python or JavaScript script using installed container libraries (`openpyxl`, `pandas`, `matplotlib`, `Pillow`, `python-docx`, HTML/CSS/JS, `soffice --headless`), then display the result on stage with `hi0.app.launch(..., layout="maximize")`.
   - Set `includeScreenshot: true` on the same `hi0_execute` call to visually verify layout, typography, and rendering without spending an extra turn.
   - *Done when* the artifact is written to disk, opened on stage, and visually verified.

3. **Keep GUI loops compact inside code (`hi0_execute`)**
   - When interacting live with Chromium, VS Code, LibreOffice, Inkscape, or GIMP, prefer `hi0.ui.snapshot()` (compact line-oriented `@e` snapshot) or `hi0.ui.observe()`, keeping filtering, retries, and `hi0.ui.click` / `fill` / `act` / `pointer` / `wait` loops inside a single script.
   - Target windows via `@w1` short refs or app IDs, and mark major milestones with `hi0.phase("<short title>")` in the user's language.
   - *Done when* the intended application state is achieved and confirmed by structured script output or the turn-end screenshot.

4. **Publish deliverables & versioned Artifacts (`hi0.deliver` & `hi0_artifact_*`)**
   - Write standalone deliverable files (PDF, XLSX, PNG, DOCX, etc.) into `os.getcwd()` (`/host/<project>` when mounted, otherwise `/workspace/out/`) and call `hi0.deliver(path, "<clear human title in user language>")` for final user-facing files only.
   - **Versioned Interactive Artifacts (`hi0_artifact_publish` / `hi0_artifact_read` / `hi0_artifact_check` / `hi0_artifact_data`)**: whenever building an interactive webpage, dashboard, chart, diagram, 3D scene, prototype, or AI-powered micro-app, publish it directly with `hi0_artifact_publish` (supports `html`, standalone React `tsx`/`jsx`, `files`, incremental `edits`, `template`: `data`|`docs`|`slides`|`sheets`|`whiteboard`|`3d`, and `capabilities`: `db`, `assets`, `sample`, `downloads`, `comments`, `backend`). Use Hi0's zero-CDN bundled offline libraries under `/__hi0_libs/` (`react.js`, `react-dom.js`, `jsx.js`, `tailwind.js`, `lucide.js`, `recharts.js`, `chart.js`, `d3.js`, `three.js`, `mermaid.js`, `katex.js`, `marked.js`, `papaparse.js`, `lodash.js`, `fonts.css`, `importmap.json`), seed persistent SQLite data via `hi0_artifact_data`, and verify live rendering/console/layout/screenshots with `hi0_artifact_check`.
   - *Done when* every requested deliverable exists on disk and is registered via `hi0.deliver`, or published and verified via `hi0_artifact_publish` + `hi0_artifact_check`.

5. **Yield cleanly to the human (`human_takeover`)**
   - When hitting authentication, 2FA, CAPTCHA, payment, or a decision requiring human judgment, call `human_takeover(reason, kind, app)` and pause.
   - If any tool returns `HUMAN_IN_CONTROL` or `PAUSED`, stop issuing desktop actions and wait for handback; after handback, re-run `hi0.ui.snapshot()` / `hi0.ui.observe()` because `epoch` increments and earlier `@e` refs expire.
   - *Done when* control returns and fresh refs are observed.

## Guardrails

- **Match user language**: write `title`, `declare` titles, `hi0.phase(...)`, and `hi0.deliver(...)` titles in the same language as the user prompt.
- **Respect network egress policy**: if `hi0_search` reports `networkEgress.mode === "none"` (offline) or `"allowlist"`, do not spin retrying blocked external URLs — work offline or tell the user which domain needs allowlisting.
- **Keep summaries compact**: pass `@e` refs returned by `hi0.ui.snapshot()` / `hi0.ui.observe()` or logical `(x, y)` coordinates to `hi0.ui.click(...)`; filter inside code and return concise summaries via `hi0.result(...)`.
- **Keep deliverables clean**: reserve `hi0.deliver(...)` for finished user files; leave scratch scripts, debug screenshots, and auxiliary `.css`/`.js` helpers undeclared.
- **Deploy & preview projects cleanly**: when asked to run or deploy a repository/app in Hi0, call `hi0_search("deploy")` first; if the user did not specify a destination, briefly clarify local isolated preview (`hi0.app.expose(name, port)` -> `http://<name>.hi0.localhost:<hubPort>`) vs publishing online, verify live pages with `hi0.ui.console(level="error")` + `hi0.ui.network(failed_only=True)`, and use `hi0.app.allow_oauth_callback(port)` before `human_takeover(kind="login")` whenever a CLI needs a `http://localhost:<port>` OAuth redirect.
- **Avoid loopback console recursion**: serve preview servers on a free port (such as `4173` or `5173`) or open `file:///workspace/...` directly rather than Hi0's own hub port.
- **Verify visually before claiming success**: inspect the screenshot returned by `includeScreenshot: true` (or a targeted `hi0_screenshot`) whenever visual layout, charts, diagrams, or rendered webpages matter.

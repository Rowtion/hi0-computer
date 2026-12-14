use serde::Serialize;

use crate::i18n::InstallerStrings;

/// Serialize a value to JSON that is safe to embed verbatim inside an HTML `<script>` block
/// (prevents `</script>` breakout, HTML comment injection, and JS line-separator syntax errors).
pub fn to_safe_inline_json<T: Serialize>(value: &T, fallback: &str) -> String {
    let raw = serde_json::to_string(value).unwrap_or_else(|_| fallback.to_string());
    raw.replace('&', "\\u0026")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

pub fn build_installer_html(
    strings: &InstallerStrings,
    version: &str,
    default_dir: &str,
    initial_mode: &str,
) -> String {
    let strings_json = to_safe_inline_json(strings, "{}");
    let dir_json = to_safe_inline_json(&default_dir, "\"\"");
    let ver_json = to_safe_inline_json(&version, "\"0.3.0\"");
    let mode_json = to_safe_inline_json(&initial_mode, "\"ready\"");
    let locale = strings.locale;

    format!(
        r#"<!doctype html>
<html lang="{locale}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  :root {{
    color-scheme: light dark;
    --bg: #F9F9FA;
    --card: #FFFFFF;
    --ink: #111318;
    --ink-primary: #1C1F26;
    --sub: #525866;
    --muted: #616775;
    --sunken: #EFEFF2;
    --border: rgba(17, 19, 24, 0.085);
    --rim: rgba(255, 255, 255, 0.92);
    --accent: #1868C4;
    --accent-hover: #1459AC;
    --accent-focus: #1868C4;
    --btn-sec: #FFFFFF;
    --btn-sec-hover: #EAEAEF;
    --btn-sec-ink: #1C1F26;
    --btn-danger: #C93838;
    --btn-danger-hover: #AE2C2C;
    --track: #D8D8DF;
    --ctrl-hover: #EAEAEF;
    --badge-ok-bg: rgba(22, 128, 63, 0.11);
    --badge-ok-fg: #16803F;
    --badge-err-bg: rgba(201, 56, 56, 0.11);
    --badge-err-fg: #C93838;
    --mark-bg: #FFFFFF;
    --mark-stroke: rgba(17, 19, 24, 0.085);
    --mark-fg: #111318;
    --mark-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 1px 3px rgba(17, 19, 24, 0.045);
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #05070A;
      --card: #0B0E13;
      --ink: #FFFFFF;
      --ink-primary: #EAF0F7;
      --sub: #92A2B4;
      --muted: #77879A;
      --sunken: #0E131B;
      --border: rgba(196, 226, 248, 0.08);
      --rim: rgba(196, 226, 248, 0.14);
      --accent: #2474DB;
      --accent-hover: #3888F0;
      --accent-focus: #58A0F8;
      --btn-sec: #121720;
      --btn-sec-hover: #181F2B;
      --btn-sec-ink: #EAF0F7;
      --btn-danger: #C93838;
      --btn-danger-hover: #B02D2D;
      --track: #222936;
      --ctrl-hover: #181F2B;
      --badge-ok-bg: rgba(43, 194, 104, 0.14);
      --badge-ok-fg: #2BC268;
      --badge-err-bg: rgba(240, 106, 106, 0.14);
      --badge-err-fg: #F06A6A;
      --mark-bg: #0B0E13;
      --mark-stroke: rgba(196, 226, 248, 0.14);
      --mark-fg: #EAF0F7;
      --mark-shadow: inset 0 1px 0 rgba(196, 226, 248, 0.14), 0 6px 18px rgba(0, 0, 0, 0.52);
    }}
  }}
  html, body {{
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    user-select: none;
    font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
    background: var(--bg);
    color: var(--ink-primary);
  }}
  .shell {{
    width: 100%;
    height: 100%;
    background: var(--bg);
    box-shadow: inset 0 1px 0 var(--rim);
    display: flex;
    flex-direction: column;
  }}
  .titlebar {{
    height: 36px;
    padding: 0 10px 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }}
  .corner-label {{
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    letter-spacing: -0.01em;
  }}
  .win-ctrls {{
    display: flex;
    align-items: center;
    gap: 2px;
  }}
  .ctrl-btn {{
    width: 28px;
    height: 24px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease;
  }}
  .ctrl-btn:hover {{ background: var(--ctrl-hover); color: var(--ink); }}
  .ctrl-btn.close:hover {{ background: #C93838; color: #FFFFFF; }}
  .ctrl-btn:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 2px; }}
  .ctrl-btn:disabled {{ opacity: 0.35; cursor: default; pointer-events: none; }}

  .body {{
    flex: 1;
    padding: 16px 32px 26px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
  }}
  .logo-wrap {{
    position: relative;
    margin-bottom: 14px;
  }}
  .logo-tile {{
    width: 58px;
    height: 58px;
    border-radius: 14px;
    background: var(--mark-bg);
    border: 1px solid var(--mark-stroke);
    box-shadow: var(--mark-shadow);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--mark-fg);
  }}
  .badge {{
    position: absolute;
    right: -5px;
    bottom: -5px;
    width: 24px;
    height: 24px;
    border-radius: 9999px;
    display: none;
    align-items: center;
    justify-content: center;
    background: var(--badge-ok-bg);
    color: var(--badge-ok-fg);
    border: 2px solid var(--bg);
  }}
  .badge.show {{ display: flex; }}
  .badge.err {{ background: var(--badge-err-bg); color: var(--badge-err-fg); }}

  h1 {{
    margin: 0;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--ink);
  }}
  .sub {{
    margin: 6px 0 22px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--sub);
    max-width: 348px;
    word-break: break-word;
  }}

  /* Hover-only iridescent focus rim per DESIGN.md §3 */
  .irid-wrap {{
    border-radius: 10px;
    padding: 1.5px;
    background: transparent;
    transition: background 180ms ease, transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
  }}
  .irid-wrap:hover, .irid-wrap:focus-within {{
    background: linear-gradient(120deg, #42b9ff 0%, #7f9cff 28%, #d78bf9 56%, #f89ec4 80%, #66d2ff 100%);
  }}
  .irid-wrap:active {{ transform: scale(0.985); }}

  .btn {{
    height: 36px;
    border-radius: 8px;
    border: 0;
    font: inherit;
    font-size: 13px;
    font-weight: 560;
    cursor: pointer;
    padding: 0 20px;
    transition: background 140ms ease, opacity 140ms ease;
  }}
  .btn:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 2px; }}
  .btn-primary {{ background: var(--accent); color: #FFFFFF; width: 100%; }}
  .btn-primary:hover {{ background: var(--accent-hover); }}
  .btn-secondary {{
    background: var(--btn-sec);
    color: var(--btn-sec-ink);
    border: 1px solid var(--border);
  }}
  .btn-secondary:hover {{ background: var(--btn-sec-hover); }}
  .btn-danger {{ background: var(--btn-danger); color: #FFFFFF; }}
  .btn-danger:hover {{ background: var(--btn-danger-hover); }}

  .w-main {{ width: 224px; }}
  .row-actions {{
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
  }}

  .path-toggle {{
    margin-top: 14px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    padding: 3px 8px;
    border-radius: 6px;
    max-width: 100%;
  }}
  .path-toggle:hover {{ color: var(--sub); background: var(--ctrl-hover); }}
  .path-toggle:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 2px; }}
  #path-summary {{
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 320px;
  }}
  .chevron {{ transition: transform 180ms ease; flex-shrink: 0; }}
  .chevron.open {{ transform: rotate(180deg); }}

  .drawer {{
    width: 100%;
    margin-top: 10px;
    display: none;
  }}
  .drawer.open {{ display: block; }}
  .sunken-box {{
    background: var(--sunken);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 10px 12px;
    text-align: left;
  }}
  .path-label {{
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--sub);
    margin: 0 0 6px 2px;
  }}
  .path-row {{
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 10px;
  }}
  .path-input {{
    flex: 1;
    min-width: 0;
    height: 28px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--card);
    color: var(--ink-primary);
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-size: 12px;
    padding: 0 8px;
  }}
  .path-input:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 1px; }}
  .btn-sm {{
    height: 28px;
    padding: 0 10px;
    font-size: 12px;
    border-radius: 6px;
  }}
  .check-label {{
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: var(--sub);
    cursor: pointer;
    padding: 2px 2px;
  }}
  .check-label input {{ accent-color: var(--accent); margin: 0; }}
  .check-label input:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 2px; }}

  .prog-wrap {{
    width: 100%;
    max-width: 320px;
  }}
  .track {{
    position: relative;
    width: 100%;
    height: 6px;
    border-radius: 9999px;
    background: var(--track);
    overflow: hidden;
  }}
  .fill {{
    height: 100%;
    width: 0%;
    border-radius: 9999px;
    background: var(--accent);
    transition: width 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }}
  @keyframes indeterminateSlide {{
    0% {{ transform: translateX(-100%); }}
    100% {{ transform: translateX(350%); }}
  }}
  .fill.indeterminate {{
    width: 32% !important;
    transition: none;
    animation: indeterminateSlide 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }}
  .prog-meta {{
    margin-top: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
    gap: 8px;
  }}
  .prog-stage {{ color: var(--sub); text-align: left; }}
  .prog-pct {{
    color: var(--muted);
    font-family: "Cascadia Mono", "Consolas", monospace;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }}

  .view {{ display: none; width: 100%; flex-direction: column; align-items: center; }}
  .view.active {{ display: flex; }}

  @media (prefers-reduced-motion: reduce) {{
    *, *::before, *::after {{ transition: none !important; animation: none !important; }}
    .fill.indeterminate {{ width: 100% !important; opacity: 0.6; }}
  }}
</style>
</head>
<body>
<div class="shell">
  <div class="titlebar" id="titlebar">
    <span class="corner-label" id="corner-label"></span>
    <div class="win-ctrls">
      <button type="button" class="ctrl-btn" id="btn-min" aria-label="Minimize">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1.5 5h7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
      <button type="button" class="ctrl-btn close" id="btn-close" aria-label="Close">
        <svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 2l6 6M8 2L2 8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>

  <div class="body">
    <div class="logo-wrap">
      <div class="logo-tile" aria-hidden="true">
        <svg xmlns="http://www.w3.org/2000/svg" width="38" height="38" viewBox="132 132 760 760" fill="none">
          <path fill="currentColor" fill-rule="evenodd" d="M 452.5 184.1 A 27.0 27.0 0 0 1 472.4 181.9 L 753.9 259.7 A 26.0 26.0 0 0 1 773.0 284.8 L 773.0 304.6 A 6.0 6.0 0 0 0 777.2 310.3 L 800.0 317.6 A 20.0 20.0 0 0 1 814.0 336.6 L 814.0 524.6 A 22.0 22.0 0 0 1 804.7 542.6 L 772.1 565.5 A 5.0 5.0 0 0 0 770.0 569.6 L 770.0 573.3 A 5.0 5.0 0 0 0 773.6 578.1 L 799.7 585.8 A 20.0 20.0 0 0 1 814.0 604.9 L 814.0 664.4 A 22.0 22.0 0 0 1 804.4 682.5 L 576.2 838.0 A 26.0 26.0 0 0 1 554.1 841.4 L 227.1 743.1 A 24.0 24.0 0 0 1 210.0 720.2 L 210.0 695.0 A 22.0 22.0 0 0 1 216.3 679.6 L 296.7 597.4 A 22.0 22.0 0 0 1 316.6 591.2 L 351.1 597.9 A 5.0 5.0 0 0 0 357.0 592.9 L 357.0 584.7 A 5.0 5.0 0 0 0 353.5 579.9 L 320.5 569.5 A 25.0 25.0 0 0 1 303.0 545.7 L 303.0 278.4 A 24.0 24.0 0 0 1 315.7 257.2 Z M 374.5 322.8 C 420.2 328.0 526.8 360.0 572.5 382.2 C 589.9 387.4 600.5 401.2 600.5 418.6 C 606.0 453.7 606.0 542.8 600.5 574.6 C 600.5 592.0 589.9 599.4 572.5 594.2 C 526.8 589.0 420.2 557.0 374.5 534.8 C 357.1 529.6 346.5 515.8 346.5 498.4 C 341.0 463.3 341.0 374.2 346.5 342.4 C 346.5 325.0 357.1 317.6 374.5 322.8 Z M 318.3 689.3 A 7.5 7.5 0 0 1 325.9 687.3 L 465.1 729.1 A 6.6 6.6 0 0 1 467.9 740.0 L 462.2 745.9 A 7.5 7.5 0 0 1 454.6 747.9 L 315.4 706.1 A 6.6 6.6 0 0 1 312.6 695.2 Z M 559.2 694.9 A 5.5 5.5 0 0 1 564.7 693.5 L 586.8 700.1 A 5.5 5.5 0 0 1 589.2 709.2 L 576.8 721.9 A 5.5 5.5 0 0 1 571.3 723.3 L 549.2 716.7 A 5.5 5.5 0 0 1 546.8 707.6 Z M 432.0 425.8 L 432.0 464.8 C 432.0 475.2 423.5 481.2 413.0 478.1 C 402.5 474.9 394.0 463.8 394.0 453.3 L 394.0 414.3 C 394.0 403.9 402.5 397.9 413.0 401.1 C 423.5 404.2 432.0 415.3 432.0 425.8 Z M 544.5 459.5 L 544.5 498.5 C 544.5 509.0 536.0 514.9 525.5 511.8 C 515.0 508.7 506.5 497.6 506.5 487.1 L 506.5 448.1 C 506.5 437.6 515.0 431.7 525.5 434.8 C 536.0 437.9 544.5 449.0 544.5 459.5 Z" />
        </svg>
      </div>
      <span class="badge" id="status-badge">
        <svg id="badge-icon-ok" width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M3 7.5l2.6 2.6L11 4.2" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <svg id="badge-icon-err" style="display:none" width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      </span>
    </div>

    <h1 id="title">Hi0 Computer</h1>
    <p class="sub" id="subtitle"></p>

    <!-- Ready -->
    <div class="view" id="view-ready">
      <div class="irid-wrap w-main">
        <button type="button" class="btn btn-primary" id="btn-install"></button>
      </div>
      <button type="button" class="path-toggle" id="btn-toggle-opts" aria-expanded="false" aria-controls="drawer">
        <span id="path-summary"></span>
        <svg class="chevron" id="chevron" width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <div class="drawer" id="drawer">
        <div class="sunken-box">
          <label class="path-label" for="install-path" id="lbl-install-path"></label>
          <div class="path-row">
            <input class="path-input" id="install-path" type="text" />
            <button type="button" class="btn btn-secondary btn-sm" id="btn-browse"></button>
          </div>
          <label class="check-label">
            <input type="checkbox" id="chk-shortcut" checked />
            <span id="lbl-shortcut"></span>
          </label>
        </div>
      </div>
    </div>

    <!-- Installing / Uninstalling Progress -->
    <div class="view" id="view-progress">
      <div class="prog-wrap">
        <div class="track" id="prog-track" role="progressbar" aria-valuemin="0" aria-valuemax="100">
          <div class="fill" id="prog-fill"></div>
        </div>
        <div class="prog-meta">
          <span class="prog-stage" id="prog-stage"></span>
          <span class="prog-pct" id="prog-pct"></span>
        </div>
      </div>
    </div>

    <!-- Reboot Required -->
    <div class="view" id="view-reboot">
      <div class="row-actions">
        <div class="irid-wrap" style="width: 148px">
          <button type="button" class="btn btn-primary" id="btn-reboot-now"></button>
        </div>
        <button type="button" class="btn btn-secondary" style="min-width: 108px" id="btn-reboot-later"></button>
      </div>
    </div>

    <!-- Done (Direct Launch) -->
    <div class="view" id="view-done">
      <div class="irid-wrap w-main">
        <button type="button" class="btn btn-primary" id="btn-launch"></button>
      </div>
    </div>

    <!-- Uninstall Confirm -->
    <div class="view" id="view-uninstall">
      <label class="check-label" style="margin-bottom: 18px">
        <input type="checkbox" id="chk-purge" />
        <span id="lbl-purge"></span>
      </label>
      <div class="row-actions">
        <button type="button" class="btn btn-danger" style="min-width: 124px" id="btn-uninst-go"></button>
        <button type="button" class="btn btn-secondary" style="min-width: 108px" id="btn-uninst-cancel"></button>
      </div>
    </div>

    <!-- Uninstall Done / Error -->
    <div class="view" id="view-finish-close">
      <div class="row-actions">
        <button type="button" class="btn btn-primary" style="min-width: 140px; display:none" id="btn-retry"></button>
        <button type="button" class="btn btn-secondary" style="min-width: 140px" id="btn-finish-close"></button>
      </div>
    </div>
  </div>
</div>

<script>
  const S = {strings_json};
  const VERSION = {ver_json};
  const DEFAULT_DIR = {dir_json};
  const INITIAL_MODE = {mode_json};

  function post(msg) {{
    if (window.ipc && window.ipc.postMessage) {{
      window.ipc.postMessage(JSON.stringify(msg));
    }}
  }}

  const titleEl = document.getElementById('title');
  const subEl = document.getElementById('subtitle');
  const cornerEl = document.getElementById('corner-label');
  const badgeEl = document.getElementById('status-badge');
  const badgeOk = document.getElementById('badge-icon-ok');
  const badgeErr = document.getElementById('badge-icon-err');
  const btnMin = document.getElementById('btn-min');
  const btnClose = document.getElementById('btn-close');
  const btnToggleOpts = document.getElementById('btn-toggle-opts');
  const pathInput = document.getElementById('install-path');
  const pathSummary = document.getElementById('path-summary');
  const drawer = document.getElementById('drawer');
  const chevron = document.getElementById('chevron');
  const progTrack = document.getElementById('prog-track');
  const progFill = document.getElementById('prog-fill');
  const progStage = document.getElementById('prog-stage');
  const progPct = document.getElementById('prog-pct');
  const btnRetry = document.getElementById('btn-retry');

  btnMin.setAttribute('aria-label', S.minimizeAria);
  btnClose.setAttribute('aria-label', S.closeAria);
  document.getElementById('lbl-install-path').textContent = S.installPathLabel;
  document.getElementById('btn-install').textContent = S.install;
  document.getElementById('btn-browse').textContent = S.browse;
  document.getElementById('lbl-shortcut').textContent = S.shortcut;
  document.getElementById('btn-reboot-now').textContent = S.rebootNow;
  document.getElementById('btn-reboot-later').textContent = S.rebootLater;
  document.getElementById('btn-launch').textContent = S.launch;
  document.getElementById('lbl-purge').textContent = S.purge;
  document.getElementById('btn-uninst-go').textContent = S.uninstall;
  document.getElementById('btn-uninst-cancel').textContent = S.cancel;
  document.getElementById('btn-finish-close').textContent = S.close;
  btnRetry.textContent = S.retry;

  pathInput.value = DEFAULT_DIR;
  pathSummary.textContent = DEFAULT_DIR;

  let busy = false;
  let lastFlow = (INITIAL_MODE === 'uninstall') ? 'uninstall' : 'install';

  function showView(id) {{
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
  }}

  function setIndeterminateProgress(stage) {{
    progFill.classList.add('indeterminate');
    progFill.style.width = '';
    progTrack.removeAttribute('aria-valuenow');
    progStage.textContent = stage || '';
    progPct.textContent = '';
  }}

  function setDeterminateProgress(percent, stage) {{
    const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
    progFill.classList.remove('indeterminate');
    progFill.style.width = clamped + '%';
    progTrack.setAttribute('aria-valuenow', String(clamped));
    progStage.textContent = stage || '';
    progPct.textContent = clamped + '%';
  }}

  function setMode(mode, extra) {{
    badgeEl.classList.remove('show', 'err');
    badgeOk.style.display = 'block';
    badgeErr.style.display = 'none';
    btnRetry.style.display = 'none';
    busy = (mode === 'installing' || mode === 'uninstalling');
    btnClose.disabled = busy;

    if (mode === 'ready') {{
      lastFlow = 'install';
      cornerEl.textContent = S.cornerInstall;
      titleEl.textContent = 'Hi0 Computer';
      subEl.textContent = VERSION + ' · Windows x64';
      showView('view-ready');
    }} else if (mode === 'installing') {{
      lastFlow = 'install';
      cornerEl.textContent = S.cornerInstall;
      titleEl.textContent = S.installingTitle;
      subEl.textContent = S.installingSub;
      setIndeterminateProgress(S.stageStopping);
      showView('view-progress');
    }} else if (mode === 'reboot') {{
      cornerEl.textContent = S.cornerInstall;
      titleEl.textContent = S.doneTitle;
      subEl.textContent = S.rebootSub;
      badgeEl.classList.add('show');
      showView('view-reboot');
    }} else if (mode === 'done') {{
      cornerEl.textContent = S.cornerInstall;
      titleEl.textContent = S.doneTitle;
      subEl.textContent = S.doneSub;
      badgeEl.classList.add('show');
      showView('view-done');
    }} else if (mode === 'uninstall') {{
      lastFlow = 'uninstall';
      cornerEl.textContent = S.cornerUninstall;
      titleEl.textContent = S.uninstallTitle;
      subEl.textContent = S.uninstallSub;
      showView('view-uninstall');
    }} else if (mode === 'uninstalling') {{
      lastFlow = 'uninstall';
      cornerEl.textContent = S.cornerUninstall;
      titleEl.textContent = S.uninstallingTitle;
      subEl.textContent = S.uninstallingSub;
      setIndeterminateProgress(S.uninstallingSub);
      showView('view-progress');
    }} else if (mode === 'uninstall_done') {{
      cornerEl.textContent = S.cornerUninstall;
      titleEl.textContent = S.uninstallDoneTitle;
      subEl.textContent = S.uninstallDoneSub;
      badgeEl.classList.add('show');
      showView('view-finish-close');
    }} else if (mode === 'uninstall_error') {{
      lastFlow = 'uninstall';
      cornerEl.textContent = S.cornerUninstall;
      titleEl.textContent = S.uninstallErrorTitle;
      subEl.textContent = (extra && extra.message) ? extra.message : '';
      badgeEl.classList.add('show', 'err');
      badgeOk.style.display = 'none';
      badgeErr.style.display = 'block';
      btnRetry.style.display = 'inline-block';
      showView('view-finish-close');
    }} else if (mode === 'error') {{
      const isUninst = lastFlow === 'uninstall';
      cornerEl.textContent = isUninst ? S.cornerUninstall : S.cornerInstall;
      titleEl.textContent = isUninst ? S.uninstallErrorTitle : S.errorTitle;
      subEl.textContent = (extra && extra.message) ? extra.message : '';
      badgeEl.classList.add('show', 'err');
      badgeOk.style.display = 'none';
      badgeErr.style.display = 'block';
      btnRetry.style.display = 'inline-block';
      showView('view-finish-close');
    }}
  }}

  window.__hi0Installer = {{
    setProgress(percent, stage) {{
      if (percent === null || percent === undefined) {{
        setIndeterminateProgress(stage);
      }} else {{
        setDeterminateProgress(percent, stage);
      }}
    }},
    setMode(mode, message) {{
      setMode(mode, {{ message }});
    }},
    setInstallPath(dir) {{
      if (dir) {{
        pathInput.value = dir;
        pathSummary.textContent = dir;
      }}
    }}
  }};

  document.getElementById('titlebar').addEventListener('mousedown', (e) => {{
    if (e.button === 0 && !e.target.closest('button')) {{
      post({{ type: 'drag' }});
    }}
  }});
  btnMin.addEventListener('click', () => post({{ type: 'minimize' }}));
  btnClose.addEventListener('click', () => {{ if (!busy) post({{ type: 'close' }}); }});

  btnToggleOpts.addEventListener('click', () => {{
    const open = !drawer.classList.contains('open');
    drawer.classList.toggle('open', open);
    chevron.classList.toggle('open', open);
    btnToggleOpts.setAttribute('aria-expanded', open ? 'true' : 'false');
    post({{ type: 'resize', height: open ? 452 : 340 }});
  }});
  pathInput.addEventListener('input', () => {{
    pathSummary.textContent = pathInput.value.trim() || DEFAULT_DIR;
  }});
  document.getElementById('btn-browse').addEventListener('click', () => post({{ type: 'pickFolder' }}));

  document.getElementById('btn-install').addEventListener('click', () => {{
    setMode('installing');
    post({{
      type: 'install',
      path: pathInput.value.trim() || DEFAULT_DIR,
      desktopShortcut: document.getElementById('chk-shortcut').checked
    }});
  }});
  document.getElementById('btn-reboot-now').addEventListener('click', () => post({{ type: 'rebootNow' }}));
  document.getElementById('btn-reboot-later').addEventListener('click', () => post({{ type: 'close' }}));
  document.getElementById('btn-launch').addEventListener('click', () => post({{ type: 'launch' }}));
  document.getElementById('btn-uninst-go').addEventListener('click', () => {{
    setMode('uninstalling');
    post({{ type: 'uninstall', purgeCache: document.getElementById('chk-purge').checked }});
  }});
  document.getElementById('btn-uninst-cancel').addEventListener('click', () => post({{ type: 'close' }}));
  document.getElementById('btn-finish-close').addEventListener('click', () => post({{ type: 'close' }}));
  btnRetry.addEventListener('click', () => {{
    post({{ type: 'resize', height: 340 }});
    setMode(lastFlow === 'uninstall' ? 'uninstall' : 'ready');
  }});

  setMode(INITIAL_MODE);
</script>
</body>
</html>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::InstallerStrings;

    #[test]
    fn escapes_script_breakout_characters_in_embedded_json() {
        let strings = InstallerStrings::for_locale("en-US");
        let evil_dir = r"C:\Users\</script><img src=x onerror=alert(1)>&Hi0";
        let html = build_installer_html(&strings, "0.3.0", evil_dir, "ready");
        let script_start = html.find("<script>").expect("script tag present");
        let script_body = &html[script_start + "<script>".len()..];
        let script_end = script_body.find("</script>").expect("closing script tag");
        let js = &script_body[..script_end];

        assert!(!js.contains("</script>"));
        assert!(!js.contains("<img"));
        assert!(js.contains(r"\u003c/script\u003e"));
        assert!(js.contains(r"\u0026"));

        let escaped = to_safe_inline_json(&evil_dir, "\"\"");
        let parsed: String = serde_json::from_str(&escaped).expect("valid JSON string");
        assert_eq!(parsed, evil_dir);
    }

    #[test]
    fn uses_cloud_abyss_v2_2_tokens_honest_progress_and_a11y() {
        let strings = InstallerStrings::for_locale("zh-CN");
        let html = build_installer_html(&strings, "0.3.0", r"C:\Program Files\Hi0", "ready");

        // Cloud & Abyss v2.2 tokens
        assert!(html.contains("#F9F9FA"));
        assert!(html.contains("#05070A"));
        assert!(html.contains("#0B0E13"));
        assert!(!html.contains("#0F1A26"));
        assert!(!html.contains("#F2F5F9"));
        assert!(!html.contains("backdrop-filter"));

        // No fake 55% progress bar and no always-on rainbow progress fill
        assert!(!html.contains("55%"));
        assert!(!html.contains("iridSlide"));
        assert!(html.contains("indeterminate"));
        assert!(html.contains("role=\"progressbar\""));

        // Explicit label & focus-visible rings & uninstall_error retry flow
        assert!(html.contains("for=\"install-path\""));
        assert!(html.contains(":focus-visible"));
        assert!(html.contains("uninstall_error"));
        assert!(html.contains("lastFlow === 'uninstall' ? 'uninstall' : 'ready'"));
    }
}

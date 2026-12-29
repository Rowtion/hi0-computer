import Foundation

private let hi0MarkSVG = #"""
<svg xmlns="http://www.w3.org/2000/svg" width="38" height="38" viewBox="132 132 760 760" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M 452.5 184.1 A 27.0 27.0 0 0 1 472.4 181.9 L 753.9 259.7 A 26.0 26.0 0 0 1 773.0 284.8 L 773.0 304.6 A 6.0 6.0 0 0 0 777.2 310.3 L 800.0 317.6 A 20.0 20.0 0 0 1 814.0 336.6 L 814.0 524.6 A 22.0 22.0 0 0 1 804.7 542.6 L 772.1 565.5 A 5.0 5.0 0 0 0 770.0 569.6 L 770.0 573.3 A 5.0 5.0 0 0 0 773.6 578.1 L 799.7 585.8 A 20.0 20.0 0 0 1 814.0 604.9 L 814.0 664.4 A 22.0 22.0 0 0 1 804.4 682.5 L 576.2 838.0 A 26.0 26.0 0 0 1 554.1 841.4 L 227.1 743.1 A 24.0 24.0 0 0 1 210.0 720.2 L 210.0 695.0 A 22.0 22.0 0 0 1 216.3 679.6 L 296.7 597.4 A 22.0 22.0 0 0 1 316.6 591.2 L 351.1 597.9 A 5.0 5.0 0 0 0 357.0 592.9 L 357.0 584.7 A 5.0 5.0 0 0 0 353.5 579.9 L 320.5 569.5 A 25.0 25.0 0 0 1 303.0 545.7 L 303.0 278.4 A 24.0 24.0 0 0 1 315.7 257.2 Z M 374.5 322.8 C 420.2 328.0 526.8 360.0 572.5 382.2 C 589.9 387.4 600.5 401.2 600.5 418.6 C 606.0 453.7 606.0 542.8 600.5 574.6 C 600.5 592.0 589.9 599.4 572.5 594.2 C 526.8 589.0 420.2 557.0 374.5 534.8 C 357.1 529.6 346.5 515.8 346.5 498.4 C 341.0 463.3 341.0 374.2 346.5 342.4 C 346.5 325.0 357.1 317.6 374.5 322.8 Z M 318.3 689.3 A 7.5 7.5 0 0 1 325.9 687.3 L 465.1 729.1 A 6.6 6.6 0 0 1 467.9 740.0 L 462.2 745.9 A 7.5 7.5 0 0 1 454.6 747.9 L 315.4 706.1 A 6.6 6.6 0 0 1 312.6 695.2 Z M 559.2 694.9 A 5.5 5.5 0 0 1 564.7 693.5 L 586.8 700.1 A 5.5 5.5 0 0 1 589.2 709.2 L 576.8 721.9 A 5.5 5.5 0 0 1 571.3 723.3 L 549.2 716.7 A 5.5 5.5 0 0 1 546.8 707.6 Z M 432.0 425.8 L 432.0 464.8 C 432.0 475.2 423.5 481.2 413.0 478.1 C 402.5 474.9 394.0 463.8 394.0 453.3 L 394.0 414.3 C 394.0 403.9 402.5 397.9 413.0 401.1 C 423.5 404.2 432.0 415.3 432.0 425.8 Z M 544.5 459.5 L 544.5 498.5 C 544.5 509.0 536.0 514.9 525.5 511.8 C 515.0 508.7 506.5 497.6 506.5 487.1 L 506.5 448.1 C 506.5 437.6 515.0 431.7 525.5 434.8 C 536.0 437.9 544.5 449.0 544.5 459.5 Z" /></svg>
"""#

private let windowDragScript = """
  <script>
    (function() {
      var strip = document.getElementById('hi0-drag-strip');
      if (!strip) return;
      strip.addEventListener('mousedown', function(e) {
        if (e.button === 0 && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
          window.webkit.messageHandlers.hi0WindowDrag.postMessage('drag');
        }
      });
      strip.addEventListener('dblclick', function() {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0WindowDrag) {
          window.webkit.messageHandlers.hi0WindowDrag.postMessage('zoom');
        }
      });
    })();
  </script>
"""

public func escapeHTML(_ value: String) -> String {
    value
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;")
}

private func renderShellPageHTML(
    locale: String,
    allowTextSelection: Bool,
    pageCSS: String,
    bodyHTML: String
) -> String {
    let safeLocale = escapeHTML(locale)
    let userSelectRule = allowTextSelection
        ? ""
        : "\n    user-select: none; -webkit-user-select: none;"
    return """
    <!doctype html>
    <html lang="\(safeLocale)">
    <head>
    <meta charset="utf-8" />
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      :root {
        color-scheme: light dark;
        --bg: #F9F9FA;
        --card: #FFFFFF;
        --ink-strong: #111318;
        --ink: #1C1F26;
        --sub: #525866;
        --border: rgba(17, 19, 24, 0.085);
        --rim: rgba(255, 255, 255, 0.92);
        --accent: #1868C4;
        --accent-hover: #1459AC;
        --accent-focus: #1868C4;
        --spinner-track: #D8D8DF;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #05070A;
          --card: #0B0E13;
          --ink-strong: #FFFFFF;
          --ink: #EAF0F7;
          --sub: #92A2B4;
          --border: rgba(196, 226, 248, 0.08);
          --rim: rgba(196, 226, 248, 0.14);
          --accent: #3888F0;
          --accent-hover: #2474DB;
          --accent-focus: #58A0F8;
          --spinner-track: #222936;
        }
      }
      html, body {
        height: 100%; margin: 0; display: grid; place-items: center;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        background: var(--bg); color: var(--ink);\(userSelectRule)
      }
      .drag-strip {
        position: fixed; top: 0; left: 0; right: 0; height: 38px;
      }
      \(pageCSS)
    </style>
    </head>
    <body>
      <div class="drag-strip" id="hi0-drag-strip"></div>
      \(bodyHTML)
    \(windowDragScript)
    </body>
    </html>
    """
}

public func bootPageHTML(
    locale: String,
    appDisplayName: String,
    strings: ShellStrings
) -> String {
    let starting = escapeHTML(strings.bootStarting)
    let titleText = escapeHTML(appDisplayName)
    let pageCSS = """
      .boot {
        display: flex; flex-direction: column; align-items: center; gap: 14px;
        text-align: center;
      }
      .mark {
        width: 60px; height: 60px; border-radius: 16px;
        background: var(--card); border: 1px solid var(--border);
        box-shadow: inset 0 1px 0 var(--rim), 0 1px 3px rgba(17, 19, 24, 0.04);
        display: flex; align-items: center; justify-content: center;
        color: var(--ink-strong);
      }
      .title {
        margin: 0; font-size: 18px; font-weight: 600;
        letter-spacing: -0.01em; color: var(--ink-strong);
      }
      .status {
        display: inline-flex; align-items: center; gap: 8px;
        font-size: 13px; color: var(--sub);
      }
      .spinner {
        width: 14px; height: 14px; border-radius: 9999px;
        border: 2px solid var(--spinner-track);
        border-top-color: var(--accent);
        animation: hi0Spin 0.85s linear infinite;
      }
      @keyframes hi0Spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) {
        .spinner { animation: none; border-color: var(--accent); opacity: 0.65; }
      }
    """
    let bodyHTML = """
      <main class="boot" role="status" aria-live="polite">
        <div class="mark">\(hi0MarkSVG)</div>
        <h1 class="title">\(titleText)</h1>
        <div class="status">
          <span class="spinner" aria-hidden="true"></span>
          <span>\(starting)</span>
        </div>
      </main>
    """
    return renderShellPageHTML(
        locale: locale,
        allowTextSelection: false,
        pageCSS: pageCSS,
        bodyHTML: bodyHTML
    )
}

public func startupErrorPageHTML(
    locale: String,
    title: String,
    detail: String,
    strings: ShellStrings
) -> String {
    let safeTitle = escapeHTML(title)
    let safeDetail = escapeHTML(detail)
    let retryLabel = escapeHTML(strings.retry)
    let pageCSS = """
      .card {
        max-width: 440px; padding: 24px 28px; border-radius: 16px;
        background: var(--card); border: 1px solid var(--border);
        text-align: center;
        box-shadow: inset 0 1px 0 var(--rim), 0 3px 8px rgba(17, 19, 24, 0.04), 0 22px 56px rgba(17, 19, 24, 0.068);
      }
      @media (prefers-color-scheme: dark) {
        .card {
          box-shadow: inset 0 1px 0 var(--rim), 0 12px 34px rgba(0, 0, 0, 0.84);
        }
      }
      h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; color: var(--ink-strong); }
      .detail { margin: 0 0 20px; font-size: 13px; line-height: 1.55; color: var(--sub); word-break: break-word; }
      button {
        appearance: none; border: 0; border-radius: 8px;
        background: var(--accent); color: #FFFFFF; font-size: 13px; font-weight: 560;
        height: 36px; padding: 0 20px; cursor: pointer;
      }
      button:hover { background: var(--accent-hover); }
      button:focus-visible { outline: 2px solid var(--accent-focus); outline-offset: 2px; }
    """
    let bodyHTML = """
      <div class="card">
        <h1>\(safeTitle)</h1>
        <p class="detail">\(safeDetail)</p>
        <button type="button" onclick="window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.hi0Retry && window.webkit.messageHandlers.hi0Retry.postMessage('retry')">\(retryLabel)</button>
      </div>
    """
    return renderShellPageHTML(
        locale: locale,
        allowTextSelection: true,
        pageCSS: pageCSS,
        bodyHTML: bodyHTML
    )
}

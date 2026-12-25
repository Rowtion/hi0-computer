import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlapX > 0.5 && overlapY > 0.5;
}

function centerDistance(a: Rect, b: Rect): number {
  const ax = a.left + a.width / 2;
  const ay = a.top + a.height / 2;
  const bx = b.left + b.width / 2;
  const by = b.top + b.height / 2;
  return Math.hypot(ax - bx, ay - by);
}

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const playwrightCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    for (const entry of readdirSync(playwrightCache)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ]) {
        const full = join(playwrightCache, entry, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return null;
}

class CdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', (err) => rej(new Error(`CDP WebSocket error: ${String(err)}`)), {
        once: true,
      });
    });
    return new CdpSession(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: (v) => res(v as T), reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Runtime.evaluate failed',
      );
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessChrome(chromePath: string) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-hit-target-chrome-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--no-first-run',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--window-size=960,720',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  const wsUrl = await new Promise<string>((res, rej) => {
    const timeout = setTimeout(() => {
      rej(new Error(`Timed out waiting for headless Chrome DevTools endpoint.\n${stderrBuf}`));
    }, 15_000);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        res(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      rej(new Error(`Headless Chrome exited early (code ${String(code)}).\n${stderrBuf}`));
    });
  });

  const httpPort = new URL(wsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${httpPort}/json/list`);
  const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    proc.kill('SIGKILL');
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error('Could not find Chrome page target for CDP');
  }

  const cdp = await CdpSession.connect(pageTarget.webSocketDebuggerUrl);
  const cleanup = () => {
    cdp.close();
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore races while Chrome helper processes exit
    }
  };
  return { cdp, cleanup };
}

function buildHarnessHtml(): string {
  const generatedTokens = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8')
    .replace(/@import\s+["'][^"']+["'];?/g, '');
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8')
    .replace(/@import\s+["'][^"']+["'];?/g, '');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const outputsGalleryCss = readFileSync(resolve(consoleRoot, 'src/native-apps/outputs-gallery.css'), 'utf8');
  const agentModelsCss = readFileSync(resolve(consoleRoot, 'src/settings/agent-models.css'), 'utf8');
  const managedStageCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-stage.css'), 'utf8');
  const sessionViewCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'), 'utf8');

  const xIcon = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  const dotsIcon = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>';
  const gridIcon = '<svg width="11.5" height="11.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>';
  const copyIcon = '<svg width="11.5" height="11.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
  const searchIcon = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>
    ${generatedTokens}
    ${tokensCss}
    ${globalCss}
    ${consoleCss}
    ${outputsGalleryCss}
    ${agentModelsCss}
    ${managedStageCss}
    ${sessionViewCss}

    body {
      position: static;
      overflow: auto;
      padding: 24px;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 20px;
      align-content: start;
      background: #f5f6f8;
    }
    .harness-card {
      background: #ffffff;
      border: 1px solid rgba(17, 19, 24, 0.1);
      border-radius: 14px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .harness-title {
      font-size: 12px;
      font-weight: 600;
      color: #4b5563;
      margin: 0;
    }
    .harness-dock-wrap {
      position: relative;
      height: 76px;
      display: flex;
      align-items: flex-end;
      justify-content: center;
    }
    .harness-dock-wrap .hi0-dock {
      position: relative;
      left: auto;
      bottom: auto;
      transform: none;
    }
    .harness-dock-wrap .hi0-dock__item-menu {
      opacity: 1;
      pointer-events: auto;
    }
    .harness-widget .hi0-dwidget__slot-btn,
    .harness-widget .hi0-dwidget__remove {
      opacity: 0.85;
    }
    .pseudo-demo-btn {
      width: 16px;
      height: 16px;
      padding: 0;
      border-radius: 4px;
      background: rgba(24, 104, 196, 0.14);
      color: #1868c4;
    }
  </style>
</head>
<body>
  <section class="harness-card">
    <h2 class="harness-title">1. Dock Item Menu (.hi0-dock__item-menu)</h2>
    <div class="harness-dock-wrap">
      <div class="hi0-dock">
        <span class="hi0-dock__slot" id="dock-slot-1">
          <button type="button" class="hi0-dock__item" aria-label="Browser">B</button>
          <button type="button" id="dock-menu-1" class="hi0-dock__item-menu hi0-icon-hit-24" aria-label="Browser options">${dotsIcon}</button>
        </span>
        <span class="hi0-dock__slot" id="dock-slot-2">
          <button type="button" class="hi0-dock__item" aria-label="Terminal">T</button>
          <button type="button" id="dock-menu-2" class="hi0-dock__item-menu hi0-icon-hit-24" aria-label="Terminal options">${dotsIcon}</button>
        </span>
      </div>
    </div>
  </section>

  <section class="harness-card">
    <h2 class="harness-title">2. Outputs Gallery Search Clear (.hi0-og-search__clear)</h2>
    <div class="hi0-og-search">
      <span class="hi0-og-search__icon">${searchIcon}</span>
      <input
        id="og-search-input"
        type="search"
        class="hi0-og-search__input"
        value="quarterly-revenue-analysis-report-2026-final-v3.pdf"
      />
      <button type="button" id="og-search-clear" class="hi0-og-search__clear hi0-icon-hit-24" aria-label="Clear search">${xIcon}</button>
    </div>
  </section>

  <section class="harness-card">
    <h2 class="harness-title">3. Agent Model Picker Clear (.hi0-mpick__clear)</h2>
    <div class="hi0-mpick__search-wrap">
      <span class="hi0-mpick__search-ico">${searchIcon}</span>
      <input
        id="mpick-search-input"
        type="text"
        class="hi0-mpick__search-input"
        value="anthropic/claude-sonnet-4-20250514-extended-thinking"
      />
      <button type="button" id="mpick-clear" class="hi0-mpick__clear hi0-icon-hit-24" aria-label="Clear search">${xIcon}</button>
    </div>
  </section>

  <section class="harness-card">
    <h2 class="harness-title">4. Desktop Widget Actions (.hi0-dwidget__slot-btn, .hi0-dwidget__remove)</h2>
    <div class="hi0-dwidget harness-widget" data-tone="light">
      <div class="hi0-dwidget__actions">
        <button type="button" id="dwidget-slot-btn" class="hi0-dwidget__slot-btn hi0-icon-hit-24" aria-label="Move widget">${gridIcon}</button>
        <button type="button" id="dwidget-remove" class="hi0-dwidget__remove hi0-icon-hit-24" aria-label="Remove widget">${xIcon}</button>
      </div>
      <div style="font-size: 13px; font-weight: 600; padding-right: 54px;">System Telemetry</div>
      <div style="font-size: 12px; color: #616775; margin-top: 4px;">CPU 18% · Mem 4.2 GB</div>
    </div>
  </section>

  <section class="harness-card">
    <h2 class="harness-title">5. Session Detail Copy (.hi0-msess__io-copy)</h2>
    <div class="hi0-msess__io-section">
      <div class="hi0-msess__io-head">
        <span class="hi0-msess__io-label">Tool Input</span>
        <button type="button" id="msess-io-copy" class="hi0-msess__io-copy hi0-icon-hit-24" aria-label="Copy input">${copyIcon}</button>
      </div>
      <pre class="hi0-msess__io-pre">{ "path": "/workspace/report.md" }</pre>
    </div>
  </section>

  <section class="harness-card">
    <h2 class="harness-title">6. Optional Pseudo-Element Modifier (.hi0-icon-hit-24--pseudo)</h2>
    <div style="display: flex; align-items: center; gap: 12px;">
      <button type="button" id="pseudo-demo" class="hi0-icon-hit-24 hi0-icon-hit-24--pseudo pseudo-demo-btn" aria-label="Compact icon with 24px pseudo hit area">${xIcon}</button>
      <span style="font-size: 12px; color: #4b5563;">16×16 visual box with 24×24 ::after hit target</span>
    </div>
  </section>
</body>
</html>`;
}

test('WCAG 2.2 SC 2.5.8 browser geometry: all five icon buttons measure >= 24x24px with non-overlapping spacing', async (t) => {
  const chromePath = findChromiumBinary();
  if (!chromePath) {
    t.skip('No local Chromium binary found');
    return;
  }

  const html = buildHarnessHtml();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end(html);
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/`;

  const { cdp, cleanup } = await launchHeadlessChrome(chromePath);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 960,
      height: 620,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, 300));

    const measurements = await cdp.evaluate<{
      dockMenu1: Rect;
      dockSlot2: Rect;
      ogClear: Rect;
      ogInputPaddingRight: number;
      mpickClear: Rect;
      mpickInput: Rect;
      dwidgetSlot: Rect;
      dwidgetRemove: Rect;
      msessCopy: Rect;
      pseudoVisual: Rect;
      pseudoAfterWidth: number;
      pseudoAfterHeight: number;
    }>(`(() => {
      const rect = (sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const ogInputStyle = getComputedStyle(document.querySelector('#og-search-input'));
      const pseudoAfterStyle = getComputedStyle(document.querySelector('#pseudo-demo'), '::after');
      return {
        dockMenu1: rect('#dock-menu-1'),
        dockSlot2: rect('#dock-slot-2'),
        ogClear: rect('#og-search-clear'),
        ogInputPaddingRight: parseFloat(ogInputStyle.paddingRight),
        mpickClear: rect('#mpick-clear'),
        mpickInput: rect('#mpick-search-input'),
        dwidgetSlot: rect('#dwidget-slot-btn'),
        dwidgetRemove: rect('#dwidget-remove'),
        msessCopy: rect('#msess-io-copy'),
        pseudoVisual: rect('#pseudo-demo'),
        pseudoAfterWidth: parseFloat(pseudoAfterStyle.width),
        pseudoAfterHeight: parseFloat(pseudoAfterStyle.height),
      };
    })()`);

    const controls: Array<[string, Rect]> = [
      ['.hi0-dock__item-menu', measurements.dockMenu1],
      ['.hi0-og-search__clear', measurements.ogClear],
      ['.hi0-mpick__clear', measurements.mpickClear],
      ['.hi0-dwidget__slot-btn', measurements.dwidgetSlot],
      ['.hi0-dwidget__remove', measurements.dwidgetRemove],
      ['.hi0-msess__io-copy', measurements.msessCopy],
    ];

    for (const [name, box] of controls) {
      assert.ok(box.width >= 24, `${name} width (${box.width}px) must be >= 24px`);
      assert.ok(box.height >= 24, `${name} height (${box.height}px) must be >= 24px`);
    }

    // Dock menu must not overlap adjacent dock slot
    assert.equal(
      rectsOverlap(measurements.dockMenu1, measurements.dockSlot2),
      false,
      '.hi0-dock__item-menu must not overlap adjacent .hi0-dock__slot',
    );

    // Outputs gallery input right padding must keep typed text clear of the 24px button
    assert.ok(
      measurements.ogInputPaddingRight >= 32,
      `.hi0-og-search__input padding-right (${measurements.ogInputPaddingRight}px) must be >= 32px`,
    );

    // Model picker input and clear button must not overlap
    assert.equal(
      rectsOverlap(measurements.mpickInput, measurements.mpickClear),
      false,
      '.hi0-mpick__clear must not overlap .hi0-mpick__search-input',
    );

    // Desktop widget action buttons must not overlap and must have >= 24px center-to-center spacing
    assert.equal(
      rectsOverlap(measurements.dwidgetSlot, measurements.dwidgetRemove),
      false,
      '.hi0-dwidget__slot-btn and .hi0-dwidget__remove must not overlap',
    );
    const widgetCenterDist = centerDistance(measurements.dwidgetSlot, measurements.dwidgetRemove);
    assert.ok(
      widgetCenterDist >= 28 - 0.5,
      `Widget action buttons center-to-center distance (${widgetCenterDist}px) must be >= 28px`,
    );

    // Optional pseudo-element modifier keeps compact visual box while expanding ::after to >= 24x24px
    assert.equal(measurements.pseudoVisual.width, 16);
    assert.equal(measurements.pseudoVisual.height, 16);
    assert.ok(measurements.pseudoAfterWidth >= 24, '::after width must be >= 24px');
    assert.ok(measurements.pseudoAfterHeight >= 24, '::after height must be >= 24px');

    if (process.env.HI0_HIT_TARGET_SCREENSHOT) {
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.HI0_HIT_TARGET_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }
  } finally {
    cleanup();
    server.closeAllConnections?.();
    await new Promise<void>((res) => server.close(() => res()));
  }
});

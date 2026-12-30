import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findChromiumBinary, launchHeadlessChromium } from './chromium-harness';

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
      ws.addEventListener('error', (err) => rej(new Error(`CDP WebSocket error: ${String(err)}`)), { once: true });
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
  const chrome = await launchHeadlessChromium({
    chromePath,
    windowSize: '640,640',
    prefix: 'hi0-win-caption-chrome-',
  });
  let cdp: CdpSession;
  try {
    cdp = await CdpSession.connect(chrome.pageWebSocketUrl);
  } catch (error) {
    chrome.cleanup();
    throw error;
  }
  const cleanup = () => {
    cdp.close();
    chrome.cleanup();
  };
  return { cdp, cleanup };
}

function buildFixtureHtml(): string {
  const generatedTokens = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8').replace(
    /@import\s+["']\.\/tokens\.css["'];?/,
    '',
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const islandCss = readFileSync(resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'), 'utf8');
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');
  const managedStageCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-stage.css'), 'utf8');
  const liveVoiceOverlaysCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );

  return `<!doctype html>
<html lang="en" data-theme="dark" data-hi0-shell="windows">
  <head>
    <meta charset="utf-8" />
    <style>${generatedTokens}\n${tokensCss}\n${globalCss}\n${consoleCss}\n${islandCss}\n${handoffCss}\n${managedStageCss}\n${liveVoiceOverlaysCss}\n*, *::before, *::after { transition: none !important; animation: none !important; }</style>
  </head>
  <body>
    <div class="hi0-shell-drag-strip" aria-hidden="true"></div>
    <div class="hi0-shell-win-controls" role="group" aria-label="Window controls">
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Minimize"></button>
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Maximize"></button>
      <button type="button" class="hi0-shell-win-controls__btn hi0-shell-win-controls__btn--close" aria-label="Close"></button>
    </div>

    <div class="hi0-fs-exit-zone" data-visible="true">
      <div class="hi0-fs-exit-pill">
        <span class="hi0-fs-exit-pill__title">Chromium</span>
        <button type="button" class="hi0-fs-exit-pill__btn">Exit Fullscreen</button>
      </div>
    </div>

    <div class="hi0-handoff-cluster" role="status">
      <div class="hi0-handoff-bar">
        <div class="hi0-handoff-bar__body">
          <span class="hi0-handoff-bar__reason">
            Complete the two-factor authentication prompt in the browser window so the agent can safely resume your checkout workflow.
          </span>
        </div>
      </div>
    </div>

    <div class="hi0-di-anchor" data-handoff-active="false">
      <div class="hi0-di-needs-you" style="width: 520px; height: 157px; border-radius: 26px;"></div>
    </div>

    <div class="hi0-di-toast-tray" data-offset="none" style="transition: none;">
      <div class="hi0-di-toast" data-tone="info">
        <span class="hi0-di-toast__dot"></span>
        <span>Workspace preferences saved</span>
      </div>
    </div>

    <div class="hi0-live-subtitles" data-placement="top" style="top: 16px;">
      <div class="hi0-live-subtitles__stack">
        <div class="hi0-live-subtitles__viewport">
          <span class="hi0-live-subtitles__line">Checking your workspace status now</span>
        </div>
      </div>
    </div>
  </body>
</html>`;
}

const CHROME_PATH = findChromiumBinary();

test(
  '640x640 Windows shell layout: zero overlap between .hi0-shell-win-controls and top-pinned overlays',
  { skip: !CHROME_PATH },
  async () => {
    const html = buildFixtureHtml();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as { port: number }).port;
    const { cdp, cleanup } = await launchHeadlessChrome(CHROME_PATH!);

    try {
      await cdp.send('Page.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 640,
        height: 640,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
      await new Promise((r) => setTimeout(r, 250));

      const measure = async () =>
        cdp.evaluate<{
          captionHeight: string;
          captionWidth: string;
          winControls: Rect;
          dragStrip: Rect;
          diAnchor: Rect;
          diNeedsYou: Rect;
          handoffCluster: Rect;
          handoffBar: Rect;
          fsExitZone: Rect;
          fsExitPill: Rect;
          toastTray: Rect;
          liveSubtitles: Rect;
          hitAtWinClose: string | null;
          hitAtExitZone: string | null;
        }>(`(() => {
          void document.body.offsetHeight;
          const toRect = (el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          const rootStyle = getComputedStyle(document.documentElement);
          const hitWin = document.elementFromPoint(617, 18);
          const hitExit = document.elementFromPoint(320, 40);
          return {
            captionHeight: rootStyle.getPropertyValue('--hi0-win-caption-height').trim(),
            captionWidth: rootStyle.getPropertyValue('--hi0-win-caption-width').trim(),
            winControls: toRect(document.querySelector('.hi0-shell-win-controls')),
            dragStrip: toRect(document.querySelector('.hi0-shell-drag-strip')),
            diAnchor: toRect(document.querySelector('.hi0-di-anchor')),
            diNeedsYou: toRect(document.querySelector('.hi0-di-needs-you')),
            handoffCluster: toRect(document.querySelector('.hi0-handoff-cluster')),
            handoffBar: toRect(document.querySelector('.hi0-handoff-bar')),
            fsExitZone: toRect(document.querySelector('.hi0-fs-exit-zone')),
            fsExitPill: toRect(document.querySelector('.hi0-fs-exit-pill')),
            toastTray: toRect(document.querySelector('.hi0-di-toast-tray')),
            liveSubtitles: toRect(document.querySelector('.hi0-live-subtitles')),
            hitAtWinClose: hitWin ? hitWin.className : null,
            hitAtExitZone: hitExit ? hitExit.className : null,
          };
        })()`);

      // 1. Default Windows state (handoff-active="false", fs-exit-zone visible)
      const winState = await measure();
      assert.equal(winState.captionHeight, '36px');
      assert.equal(winState.captionWidth, '138px');
      assert.equal(winState.winControls.top, 0);
      assert.equal(winState.winControls.bottom, 36);
      assert.equal(winState.winControls.right, 640);
      assert.ok(winState.winControls.width >= 138, `Expected winControls width >= 138, got ${winState.winControls.width}`);
      assert.equal(winState.dragStrip.right, 640 - 138);
      assert.equal(winState.dragStrip.height, 36);

      // Zero overlap between .hi0-shell-win-controls and all three overlays
      assert.equal(winState.diNeedsYou.top, 42);
      assert.equal(rectsOverlap(winState.winControls, winState.diNeedsYou), false, 'Expanded .hi0-di-needs-you must not overlap .hi0-shell-win-controls');
      assert.equal(winState.handoffCluster.top, 42);
      assert.equal(rectsOverlap(winState.winControls, winState.handoffCluster), false, '.hi0-handoff-cluster must not overlap .hi0-shell-win-controls');
      assert.equal(winState.fsExitZone.top, 36);
      assert.equal(winState.fsExitPill.top, 44);
      assert.equal(rectsOverlap(winState.winControls, winState.fsExitZone), false, '.hi0-fs-exit-zone must not overlap .hi0-shell-win-controls');
      assert.equal(rectsOverlap(winState.winControls, winState.fsExitPill), false, '.hi0-fs-exit-pill must not overlap .hi0-shell-win-controls');
      assert.equal(winState.toastTray.top, 54);
      assert.equal(rectsOverlap(winState.winControls, winState.toastTray), false, 'Default .hi0-di-toast-tray must not overlap .hi0-shell-win-controls');
      assert.equal(winState.liveSubtitles.top, 52);
      assert.equal(rectsOverlap(winState.winControls, winState.liveSubtitles), false, 'Compact occluded top .hi0-live-subtitles must not overlap .hi0-shell-win-controls');

      // Island-offset toast clears collapsed Dynamic Island (top 42px, height ~36px -> bottom 78px) and caption controls
      await cdp.evaluate(`document.querySelector('.hi0-di-toast-tray').setAttribute('data-offset', 'island')`);
      const islandToastState = await measure();
      assert.equal(islandToastState.toastTray.top, 102);
      assert.equal(rectsOverlap(islandToastState.winControls, islandToastState.toastTray), false, 'Island-offset .hi0-di-toast-tray must not overlap .hi0-shell-win-controls');
      assert.ok(islandToastState.toastTray.top > 78, `Island-offset toast (top=${islandToastState.toastTray.top}) must clear collapsed Windows Dynamic Island`);

      // Fullscreen Windows mode keeps top live subtitles at their inline offset without extra caption margin
      await cdp.evaluate(`(() => {
        const sub = document.querySelector('.hi0-live-subtitles');
        if (sub) sub.style.transition = 'none';
        document.documentElement.setAttribute('data-hi0-fullscreen', 'true');
      })()`);
      const winFullscreenState = await measure();
      assert.equal(winFullscreenState.liveSubtitles.top, 16);
      await cdp.evaluate(`document.documentElement.removeAttribute('data-hi0-fullscreen')`);

      // Hit-testing: caption controls remain clickable; exit zone is hoverable right below caption strip
      assert.match(winState.hitAtWinClose ?? '', /hi0-shell-win-controls__btn/);
      assert.match(winState.hitAtExitZone ?? '', /hi0-fs-exit-zone/);

      // 2. Active handoff state: .hi0-di-anchor[data-handoff-active='true'] and .hi0-di-toast-tray[data-offset='handoff'] clear 2-line wrapped .hi0-handoff-bar
      await cdp.evaluate(`(() => {
        const anchor = document.querySelector('.hi0-di-anchor');
        anchor.style.transition = 'none';
        anchor.setAttribute('data-handoff-active', 'true');
        document.querySelector('.hi0-fs-exit-zone').setAttribute('data-visible', 'false');
        document.querySelector('.hi0-di-toast-tray').setAttribute('data-offset', 'handoff');
      })()`);

      const handoffState = await measure();
      assert.equal(handoffState.diNeedsYou.top, 94);
      assert.equal(handoffState.toastTray.top, 108);
      assert.ok(
        handoffState.handoffBar.height > 40,
        `Expected 2-line wrapped handoff bar at 640px (height > 40px), got ${handoffState.handoffBar.height}`,
      );
      assert.equal(rectsOverlap(handoffState.winControls, handoffState.diNeedsYou), false, 'Handoff-active .hi0-di-needs-you must not overlap .hi0-shell-win-controls');
      assert.equal(rectsOverlap(handoffState.winControls, handoffState.fsExitZone), false, 'Collapsed .hi0-fs-exit-zone must not overlap .hi0-shell-win-controls');
      assert.equal(rectsOverlap(handoffState.winControls, handoffState.toastTray), false, 'Handoff-offset .hi0-di-toast-tray must not overlap .hi0-shell-win-controls');
      assert.equal(
        rectsOverlap(handoffState.handoffCluster, handoffState.diNeedsYou),
        false,
        `2-line wrapped .hi0-handoff-cluster (bottom=${handoffState.handoffCluster.bottom}) must not collide with .hi0-di-anchor[data-handoff-active='true'] (top=${handoffState.diNeedsYou.top})`,
      );
      assert.equal(
        rectsOverlap(handoffState.handoffCluster, handoffState.toastTray),
        false,
        `2-line wrapped .hi0-handoff-cluster (bottom=${handoffState.handoffCluster.bottom}) must not collide with .hi0-di-toast-tray[data-offset='handoff'] (top=${handoffState.toastTray.top})`,
      );

      // 3. Non-Windows shell keeps --hi0-win-caption-height: 0px and original offsets unchanged
      await cdp.evaluate(`(() => {
        document.documentElement.removeAttribute('data-hi0-shell');
        document.querySelector('.hi0-di-anchor').setAttribute('data-handoff-active', 'false');
        document.querySelector('.hi0-di-toast-tray').setAttribute('data-offset', 'none');
      })()`);
      const nonWinState = await measure();
      assert.equal(nonWinState.captionHeight, '0px');
      assert.equal(nonWinState.captionWidth, '0px');
      assert.equal(nonWinState.diNeedsYou.top, 18);
      assert.equal(nonWinState.handoffCluster.top, 12);
      assert.equal(nonWinState.fsExitZone.top, 0);
      assert.equal(nonWinState.toastTray.top, 18);
      assert.equal(nonWinState.liveSubtitles.top, 16);

      await cdp.evaluate(`document.querySelector('.hi0-di-toast-tray').setAttribute('data-offset', 'island')`);
      const nonWinIslandToast = await measure();
      assert.equal(nonWinIslandToast.toastTray.top, 66);

      await cdp.evaluate(`(() => {
        document.querySelector('.hi0-di-anchor').setAttribute('data-handoff-active', 'true');
        document.querySelector('.hi0-di-toast-tray').setAttribute('data-offset', 'handoff');
      })()`);
      const nonWinHandoffState = await measure();
      assert.equal(nonWinHandoffState.diNeedsYou.top, 64);
      assert.equal(nonWinHandoffState.toastTray.top, 72);
    } finally {
      cleanup();
      await new Promise<void>((res) => server.close(() => res()));
    }
  },
);

function buildV3OverlaysFixtureHtml(): string {
  const generatedTokens = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8').replace(
    /@import\s+["']\.\/tokens\.css["'];?/,
    '',
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const companionDrawerCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/right-companion-drawer.css'),
    'utf8',
  );
  const workspaceStripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const shellRailCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/hi0-shell-rail.css'), 'utf8');
  const managedStageCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-stage.css'), 'utf8');

  const missionCards = Array.from(
    { length: 6 },
    (_, i) =>
      `<div class="hi0-mission-card-wrap"><button type="button" class="hi0-mission-card"><div class="hi0-mission-card__preview"></div><span>Space ${i + 1}</span></button></div>`,
  ).join('');

  return `<!doctype html>
<html lang="en" data-theme="dark" data-hi0-shell="windows">
  <head>
    <meta charset="utf-8" />
    <style>${generatedTokens}\n${tokensCss}\n${globalCss}\n${consoleCss}\n${companionDrawerCss}\n${workspaceStripCss}\n${shellRailCss}\n${managedStageCss}\n*, *::before, *::after { transition: none !important; animation: none !important; }\n.hi0-workspace-strip:not([data-open='true']) .hi0-execution-popover { display: none; }\n.hi0-workspace-strip[data-open='true'] .hi0-di-island__pill-row { display: none; }</style>
  </head>
  <body>
    <div class="hi0-shell-drag-strip" aria-hidden="true"></div>
    <div class="hi0-shell-win-controls" role="group" aria-label="Window controls">
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Minimize"></button>
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Maximize"></button>
      <button type="button" class="hi0-shell-win-controls__btn hi0-shell-win-controls__btn--close" aria-label="Close"></button>
    </div>

    <div class="hi0-workspace-strip-host" data-workspace-strip="true">
      <div class="hi0-workspace-strip-shell">
        <div class="hi0-workspace-strip-row" role="toolbar" aria-label="Workspace strip">
          <button type="button" class="hi0-workspace-strip__spaces-orb" data-multi="true" aria-label="Switch spaces">
            <span class="hi0-workspace-strip__switcher-count">3</span>
          </button>
          <div class="hi0-workspace-strip" data-hi0-scope="dark-obsidian" data-state="working">
            <div class="hi0-di-island__pill-row">
              <button type="button" class="hi0-workspace-strip__flow-pill">
                <span class="hi0-di-island__left">
                  <span class="hi0-workspace-strip__dot" data-status="running"></span>
                  <span class="hi0-di-island__space-tag">Space 1</span>
                  <span class="hi0-di-island__sep">·</span>
                  <span class="hi0-workspace-strip__flow-text">Reviewing deployment logs across active desktop workspaces</span>
                </span>
              </button>
              <button type="button" class="hi0-di-island__stop-cta" aria-label="Stop">Stop</button>
            </div>
            <section class="hi0-execution-popover" data-execution-flow-popover="true" data-status="running">
              <div class="hi0-di-island__expanded-bar">
                <div class="hi0-execution-popover__title-wrap">
                  <span class="hi0-workspace-strip__dot" data-status="running"></span>
                  <h3 class="hi0-execution-popover__title">Reviewing deployment logs across active desktop workspaces</h3>
                </div>
                <div class="hi0-di-island__expanded-tools">
                  <span class="hi0-execution-popover__clock">01:24</span>
                  <button type="button" class="hi0-di-island__close-btn" data-test-expand="true" aria-label="Activity">M</button>
                  <button type="button" class="hi0-di-island__close-btn" data-test-close="true" aria-label="Close">X</button>
                </div>
              </div>
              <p class="hi0-execution-popover__phase">Inspecting build artifacts and verifying safe-area bounds.</p>
            </section>
          </div>
        </div>
      </div>
    </div>

    <aside class="hi0-companion-sheet" data-open="true" data-dock-side="right">
      <button type="button" class="hi0-companion-sheet__close" aria-label="Close drawer">X</button>
    </aside>

    <nav class="hi0-m3-rail" data-shell-layout="docked" data-shell-edge="right">
      <div class="hi0-m3-rail__surface">
        <div class="hi0-m3-rail__upper">
          <button type="button" class="hi0-m3-rail__btn" style="width:40px;height:40px;" aria-label="Top rail action">A</button>
        </div>
      </div>
    </nav>

    <div class="hi0-spirit-text-receipt" data-placement="top" data-occluded="true" style="top: 16px;">
      <div class="hi0-spirit-text-receipt__pill">
        <span class="hi0-spirit-text-receipt__text">Checking deployment status across workspaces</span>
        <button type="button" class="hi0-spirit-text-receipt__close" aria-label="Dismiss">X</button>
      </div>
    </div>

    <div class="hi0-mission-backdrop" style="display: none;">
      <div class="hi0-mission-band">
        <div class="hi0-mission-band__track">${missionCards}</div>
      </div>
    </div>
  </body>
</html>`;
}

test(
  'V3 shell overlays respect shared --hi0-shell-safe-* tokens across Windows (1280x800, 760x720 & 640x720), macOS, and fullscreen',
  { skip: !CHROME_PATH },
  async () => {
    const html = buildV3OverlaysFixtureHtml();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as { port: number }).port;
    const { cdp, cleanup } = await launchHeadlessChrome(CHROME_PATH!);

    try {
      await cdp.send('Page.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
      await new Promise((r) => setTimeout(r, 250));

      const measureV3 = async () =>
        cdp.evaluate<{
          viewportWidth: number;
          tokens: {
            winHeight: string;
            winWidth: string;
            macInset: string;
            safeTop: string;
            safeRight: string;
            safeLeft: string;
          };
          dragStrip: Rect;
          winControls: Rect;
          companionSheet: Rect;
          companionClose: Rect;
          workspaceHost: Rect;
          workspaceRow: Rect;
          spacesOrb: Rect;
          workspaceStrip: Rect;
          expandedExpandBtn: Rect | null;
          expandedCloseBtn: Rect | null;
          rightRailFirstBtn: Rect;
          textReceipt: Rect;
          missionBandPadding: { top: number; right: number; bottom: number; left: number };
          missionTrack: Rect;
          hitCompanionClose: string | null;
          hitExpandedExpand: string | null;
          hitExpandedClose: string | null;
        }>(`(() => {
          void document.body.offsetHeight;
          const toRect = (el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          const hitCenter = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return null;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return hit ? hit.className : null;
          };
          const rootStyle = getComputedStyle(document.documentElement);
          const closeEl = document.querySelector('.hi0-companion-sheet__close');
          const stripEl = document.querySelector('.hi0-workspace-strip');
          const isOpen = stripEl.getAttribute('data-open') === 'true';
          const expandBtn = isOpen ? document.querySelector('[data-test-expand="true"]') : null;
          const closeIslandBtn = isOpen ? document.querySelector('[data-test-close="true"]') : null;
          const backdrop = document.querySelector('.hi0-mission-backdrop');
          const prevDisplay = backdrop.style.display;
          backdrop.style.display = 'flex';
          void backdrop.offsetHeight;
          const bandStyle = getComputedStyle(document.querySelector('.hi0-mission-band'));
          const missionTrack = toRect(document.querySelector('.hi0-mission-band__track'));
          backdrop.style.display = prevDisplay;
          return {
            viewportWidth: window.innerWidth,
            tokens: {
              winHeight: rootStyle.getPropertyValue('--hi0-win-caption-height').trim(),
              winWidth: rootStyle.getPropertyValue('--hi0-win-caption-width').trim(),
              macInset: rootStyle.getPropertyValue('--hi0-macos-titlebar-inset').trim(),
              safeTop: rootStyle.getPropertyValue('--hi0-shell-safe-top').trim(),
              safeRight: rootStyle.getPropertyValue('--hi0-shell-safe-right').trim(),
              safeLeft: rootStyle.getPropertyValue('--hi0-shell-safe-left').trim(),
            },
            dragStrip: toRect(document.querySelector('.hi0-shell-drag-strip')),
            winControls: toRect(document.querySelector('.hi0-shell-win-controls')),
            companionSheet: toRect(document.querySelector('.hi0-companion-sheet')),
            companionClose: toRect(closeEl),
            workspaceHost: toRect(document.querySelector('.hi0-workspace-strip-host')),
            workspaceRow: toRect(document.querySelector('.hi0-workspace-strip-row')),
            spacesOrb: toRect(document.querySelector('.hi0-workspace-strip__spaces-orb')),
            workspaceStrip: toRect(stripEl),
            expandedExpandBtn: expandBtn ? toRect(expandBtn) : null,
            expandedCloseBtn: closeIslandBtn ? toRect(closeIslandBtn) : null,
            rightRailFirstBtn: toRect(document.querySelector('.hi0-m3-rail__btn')),
            textReceipt: toRect(document.querySelector('.hi0-spirit-text-receipt')),
            missionBandPadding: {
              top: parseFloat(bandStyle.paddingTop),
              right: parseFloat(bandStyle.paddingRight),
              bottom: parseFloat(bandStyle.paddingBottom),
              left: parseFloat(bandStyle.paddingLeft),
            },
            missionTrack,
            hitCompanionClose: hitCenter(closeEl),
            hitExpandedExpand: hitCenter(expandBtn),
            hitExpandedClose: hitCenter(closeIslandBtn),
          };
        })()`);

      const setStripOpen = async (open: boolean) => {
        await cdp.evaluate(`(() => {
          const strip = document.querySelector('.hi0-workspace-strip');
          if (${open}) strip.setAttribute('data-open', 'true');
          else strip.removeAttribute('data-open');
        })()`);
      };

      const assertWindowsStripBounds = (
        state: Awaited<ReturnType<typeof measureV3>>,
        label: string,
        expanded: boolean,
      ) => {
        const safeRightLimit = state.viewportWidth - 150 + 0.5;
        assert.ok(
          state.workspaceHost.top >= 36,
          `${label}: .hi0-workspace-strip-host top (${state.workspaceHost.top}) must be >= 36`,
        );
        assert.ok(
          state.spacesOrb.top >= 36,
          `${label}: .hi0-workspace-strip__spaces-orb top (${state.spacesOrb.top}) must be >= 36`,
        );
        assert.ok(
          state.workspaceStrip.top >= 36,
          `${label}: .hi0-workspace-strip top (${state.workspaceStrip.top}) must be >= 36`,
        );
        assert.equal(
          rectsOverlap(state.dragStrip, state.spacesOrb),
          false,
          `${label}: spaces orb must not overlap 36px Windows drag strip`,
        );
        assert.equal(
          rectsOverlap(state.dragStrip, state.workspaceStrip),
          false,
          `${label}: workspace strip must not overlap 36px Windows drag strip`,
        );
        assert.ok(
          state.workspaceRow.left >= state.workspaceHost.left - 0.5 &&
            state.workspaceRow.right <= state.workspaceHost.right + 0.5,
          `${label}: .hi0-workspace-strip-row [${state.workspaceRow.left}, ${state.workspaceRow.right}] must stay inside .hi0-workspace-strip-host [${state.workspaceHost.left}, ${state.workspaceHost.right}]`,
        );
        assert.ok(
          state.workspaceRow.right <= safeRightLimit,
          `${label}: .hi0-workspace-strip-row right (${state.workspaceRow.right}) must stay <= ${state.viewportWidth - 150}`,
        );
        assert.ok(
          state.workspaceStrip.right <= safeRightLimit,
          `${label}: .hi0-workspace-strip right (${state.workspaceStrip.right}) must stay <= ${state.viewportWidth - 150}`,
        );
        assert.equal(
          rectsOverlap(state.winControls, state.workspaceRow),
          false,
          `${label}: .hi0-workspace-strip-row must not overlap Windows caption controls`,
        );
        assert.equal(
          rectsOverlap(state.winControls, state.workspaceStrip),
          false,
          `${label}: .hi0-workspace-strip must not overlap Windows caption controls`,
        );
        if (expanded) {
          assert.ok(state.expandedExpandBtn, `${label}: expected expanded maximize button rect`);
          assert.ok(state.expandedCloseBtn, `${label}: expected expanded close button rect`);
          assert.match(
            state.hitExpandedExpand ?? '',
            /hi0-di-island__close-btn/,
            `${label}: hit-test on expanded maximize control should resolve to island control, got ${state.hitExpandedExpand}`,
          );
          assert.match(
            state.hitExpandedClose ?? '',
            /hi0-di-island__close-btn/,
            `${label}: hit-test on expanded close control should resolve to island control, got ${state.hitExpandedClose}`,
          );
        }
      };

      // 1. Windows windowed at standard 1280x800 (collapsed + expanded)
      const win1280 = await measureV3();
      assert.equal(win1280.tokens.winHeight, '36px');
      assert.equal(win1280.tokens.winWidth, '138px');
      assert.equal(win1280.tokens.safeTop, '36px');
      assert.equal(win1280.tokens.safeRight, '138px');
      assert.equal(win1280.tokens.safeLeft, '0px');

      assert.ok(win1280.companionClose.top >= 48, `Expected companion close top >= 48, got ${win1280.companionClose.top}`);
      assert.equal(rectsOverlap(win1280.winControls, win1280.companionClose), false, 'Companion close must not overlap Windows controls');
      assert.equal(rectsOverlap(win1280.winControls, win1280.companionSheet), false, 'Companion sheet must not overlap Windows controls');
      assert.match(win1280.hitCompanionClose ?? '', /hi0-companion-sheet__close/);

      assertWindowsStripBounds(win1280, 'Windows 1280x800 collapsed', false);

      await setStripOpen(true);
      const win1280Expanded = await measureV3();
      assertWindowsStripBounds(win1280Expanded, 'Windows 1280x800 expanded', true);
      assert.equal(
        Math.round(win1280Expanded.workspaceStrip.width),
        500,
        `Windows 1280x800 expanded card should preserve 500px max width, got ${win1280Expanded.workspaceStrip.width}`,
      );
      await setStripOpen(false);

      assert.ok(win1280.missionTrack.top >= 36, `Mission band track top (${win1280.missionTrack.top}) must clear 36px`);
      assert.ok(
        win1280.missionTrack.right <= win1280.viewportWidth - 138,
        `Mission band track right (${win1280.missionTrack.right}) must clear right: 138px`,
      );
      assert.equal(rectsOverlap(win1280.winControls, win1280.missionTrack), false, 'Mission band track must not overlap Windows controls');

      assert.ok(win1280.rightRailFirstBtn.top > 36, `Right-docked rail first button top (${win1280.rightRailFirstBtn.top}) must be > 36px`);
      assert.equal(rectsOverlap(win1280.winControls, win1280.rightRailFirstBtn), false, 'Right-docked rail top button must not overlap Windows controls');

      assert.ok(win1280.textReceipt.top >= 52, `Occluded top text receipt top (${win1280.textReceipt.top}) must clear 36px caption bar`);
      assert.equal(rectsOverlap(win1280.winControls, win1280.textReceipt), false, 'Top text receipt must not overlap Windows controls');

      // 2a. Windows windowed at narrow 640x720 (collapsed + expanded)
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 640,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await new Promise((r) => setTimeout(r, 100));

      const win640 = await measureV3();
      assert.equal(win640.viewportWidth, 640);
      assertWindowsStripBounds(win640, 'Windows 640x720 collapsed', false);

      await setStripOpen(true);
      const win640Expanded = await measureV3();
      assertWindowsStripBounds(win640Expanded, 'Windows 640x720 expanded', true);
      await setStripOpen(false);

      // 2b. Windows windowed at narrow 760x720 (collapsed + expanded)
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 760,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await new Promise((r) => setTimeout(r, 100));

      const win760 = await measureV3();
      assert.equal(win760.viewportWidth, 760);
      assertWindowsStripBounds(win760, 'Windows 760x720 collapsed', false);

      await setStripOpen(true);
      const win760Expanded = await measureV3();
      assertWindowsStripBounds(win760Expanded, 'Windows 760x720 expanded', true);
      await setStripOpen(false);

      assert.equal(rectsOverlap(win760.winControls, win760.companionClose), false, 'At 760px, companion close must not overlap Windows controls');
      assert.equal(rectsOverlap(win760.winControls, win760.rightRailFirstBtn), false, 'At 760px, right-docked rail top button must not overlap Windows controls');
      assert.equal(rectsOverlap(win760.winControls, win760.missionTrack), false, 'At 760px, mission band track must not overlap Windows controls');
      assert.equal(rectsOverlap(win760.winControls, win760.textReceipt), false, 'At 760px, top text receipt must not overlap Windows controls');

      // 3. Windows fullscreen resets all tokens to 0px and reverts all five overlays to default spacing
      await cdp.evaluate(`document.documentElement.setAttribute('data-hi0-fullscreen', 'true')`);
      const winFs = await measureV3();
      assert.equal(winFs.tokens.winHeight, '0px');
      assert.equal(winFs.tokens.winWidth, '0px');
      assert.equal(winFs.tokens.safeTop, '0px');
      assert.equal(winFs.tokens.safeRight, '0px');
      assert.equal(winFs.tokens.safeLeft, '0px');
      assert.equal(winFs.companionSheet.top, 16);
      assert.equal(winFs.companionClose.top, 29);
      assert.equal(winFs.workspaceHost.top, 18);
      assert.equal(winFs.workspaceHost.right, 760 - 84);
      assert.deepEqual(winFs.missionBandPadding, { top: 20, right: 28, bottom: 18, left: 28 });
      assert.equal(winFs.rightRailFirstBtn.top, 16);
      assert.equal(winFs.textReceipt.top, 16);

      // 4. macOS windowed clears left traffic-light area and top titlebar in Mission Control band
      await cdp.evaluate(`(() => {
        document.documentElement.removeAttribute('data-hi0-fullscreen');
        document.documentElement.setAttribute('data-hi0-shell', 'macos');
      })()`);
      const macWin = await measureV3();
      assert.equal(macWin.tokens.macInset, '28px');
      assert.equal(macWin.tokens.safeTop, '28px');
      assert.equal(macWin.tokens.safeLeft, '78px');
      assert.equal(macWin.tokens.safeRight, '0px');
      assert.ok(macWin.missionBandPadding.top >= 48, `macOS mission band top padding (${macWin.missionBandPadding.top}) must clear 28px titlebar`);
      assert.ok(macWin.missionBandPadding.left >= 106, `macOS mission band left padding (${macWin.missionBandPadding.left}) must clear 78px traffic-light area`);
      assert.ok(macWin.missionTrack.left >= 78, `macOS mission track left (${macWin.missionTrack.left}) must clear 78px traffic-light area`);
      assert.equal(macWin.companionSheet.top, 16);
      assert.equal(macWin.workspaceHost.top, 18);
      assert.equal(macWin.workspaceHost.right, 760 - 84);
      assert.equal(macWin.textReceipt.top, 16);

      // 5. macOS fullscreen resets all safe-area tokens to 0px
      await cdp.evaluate(`document.documentElement.setAttribute('data-hi0-fullscreen', 'true')`);
      const macFs = await measureV3();
      assert.equal(macFs.tokens.macInset, '0px');
      assert.equal(macFs.tokens.safeTop, '0px');
      assert.equal(macFs.tokens.safeLeft, '0px');
      assert.equal(macFs.tokens.safeRight, '0px');
      assert.equal(macFs.workspaceHost.top, 18);
      assert.deepEqual(macFs.missionBandPadding, { top: 20, right: 28, bottom: 18, left: 28 });
    } finally {
      cleanup();
      await new Promise<void>((res) => server.close(() => res()));
    }
  },
);

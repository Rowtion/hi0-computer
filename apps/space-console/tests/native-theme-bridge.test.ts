import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');
const repoRoot = resolve(consoleRoot, '..', '..');

function extractWinShellBridgeScript(): string {
  const winMain = readFileSync(resolve(repoRoot, 'apps/win-shell/src/main.rs'), 'utf8');
  const marker = 'const NATIVE_BRIDGE_INIT_SCRIPT: &str = r#"';
  const start = winMain.indexOf(marker);
  assert.notEqual(start, -1, 'NATIVE_BRIDGE_INIT_SCRIPT marker must exist in win-shell/src/main.rs');
  const bodyStart = start + marker.length;
  const end = winMain.indexOf('"#;', bodyStart);
  assert.notEqual(end, -1, 'NATIVE_BRIDGE_INIT_SCRIPT closing delimiter must exist');
  return winMain.slice(bodyStart, end);
}

test('space-console main.tsx passes raw preference (pref) to hi0Native.setTheme while stamping resolved DOM attributes', () => {
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.match(
    mainSrc,
    /document\.documentElement\.dataset\.theme\s*=\s*resolved;/,
    'main.tsx must keep dataset.theme set to resolved light/dark',
  );
  assert.match(
    mainSrc,
    /document\.documentElement\.dataset\.hi0Theme\s*=\s*resolved;/,
    'main.tsx must keep dataset.hi0Theme set to resolved light/dark',
  );
  assert.match(
    mainSrc,
    /document\.documentElement\.style\.colorScheme\s*=\s*resolved;/,
    'main.tsx must keep style.colorScheme set to resolved light/dark',
  );
  assert.match(
    mainSrc,
    /window\.hi0Native\?\.setTheme\?\.\(pref\);/,
    'main.tsx must pass raw pref (light|dark|system) to window.hi0Native.setTheme',
  );
  assert.doesNotMatch(
    mainSrc,
    /window\.hi0Native\?\.setTheme\?\.\(resolved\);/,
    'main.tsx must not pass pre-resolved theme to window.hi0Native.setTheme',
  );
});

test('space-console App.tsx passes raw themePreference to hi0Native.setTheme while stamping resolved DOM attributes', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /document\.documentElement\.dataset\.theme\s*=\s*theme;\s*document\.documentElement\.dataset\.hi0Theme\s*=\s*theme;\s*document\.documentElement\.style\.colorScheme\s*=\s*theme;\s*window\.hi0Native\?\.setTheme\?\.\(themePreference\);/,
    'App.tsx must stamp resolved theme on DOM and pass themePreference to window.hi0Native.setTheme',
  );
  assert.doesNotMatch(
    appSrc,
    /window\.hi0Native\?\.setTheme\?\.\(theme\);/,
    'App.tsx must not pass pre-resolved theme to window.hi0Native.setTheme',
  );
});

test('mac-shell hi0SetTheme resets NSWindow.appearance to nil for system theme', () => {
  const swiftSrc = readFileSync(resolve(repoRoot, 'apps/mac-shell/Sources/main.swift'), 'utf8');
  assert.match(
    swiftSrc,
    /if message\.name == "hi0SetTheme"[\s\S]*?case "dark":\s*self\.window\.appearance = NSAppearance\(named: \.darkAqua\)\s*case "light":\s*self\.window\.appearance = NSAppearance\(named: \.aqua\)\s*default:\s*self\.window\.appearance = nil/,
    'mac-shell hi0SetTheme must pin darkAqua/aqua only for explicit dark/light and reset appearance to nil otherwise',
  );
});

test('win-shell bridge resolves system theme at boot, tracks live OS changes in system mode, and stops tracking on explicit light/dark', () => {
  const script = extractWinShellBridgeScript();

  const posted: Array<Record<string, unknown>> = [];
  const listeners = new Set<(ev: { matches: boolean }) => void>();
  let systemDark = true;

  const mediaQuery = {
    get matches() {
      return systemDark;
    },
    addEventListener(event: string, cb: (ev: { matches: boolean }) => void) {
      if (event === 'change') listeners.add(cb);
    },
    removeEventListener(event: string, cb: (ev: { matches: boolean }) => void) {
      if (event === 'change') listeners.delete(cb);
    },
  };

  const emitOsThemeChange = (nextDark: boolean) => {
    systemDark = nextDark;
    for (const cb of [...listeners]) {
      cb({ matches: nextDark });
    }
  };

  const mockWindow: Record<string, unknown> = {
    ipc: {
      postMessage(raw: string) {
        posted.push(JSON.parse(raw) as Record<string, unknown>);
      },
    },
    matchMedia(query: string) {
      assert.equal(query, '(prefers-color-scheme: dark)');
      return mediaQuery;
    },
    addEventListener() {},
  };
  mockWindow.top = mockWindow;

  const sandbox = {
    window: mockWindow,
    document: {
      documentElement: { dataset: {} as Record<string, string> },
      addEventListener() {},
    },
    console: { error() {} },
  };

  vm.runInNewContext(script, sandbox);

  const hi0Native = mockWindow.hi0Native as { setTheme: (theme: string) => void };
  assert.equal(typeof hi0Native?.setTheme, 'function');

  // 1. Initial boot in dark mode sends system + resolved dark and registers exactly one listener.
  assert.deepEqual(posted, [{ type: 'setTheme', theme: 'system', resolved: 'dark' }]);
  assert.equal(listeners.size, 1);

  // 2. Repeated setTheme('system') from main.tsx / App.tsx must not duplicate listeners.
  hi0Native.setTheme('system');
  assert.equal(listeners.size, 1);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'system', resolved: 'dark' });

  // 3. Live OS change to light and back to dark updates native chrome while in system mode.
  emitOsThemeChange(false);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'system', resolved: 'light' });
  emitOsThemeChange(true);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'system', resolved: 'dark' });

  // 4. Selecting explicit light stops tracking OS theme changes.
  const countBeforeLight = posted.length;
  hi0Native.setTheme('light');
  assert.equal(listeners.size, 0);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'light' });
  assert.equal(posted.length, countBeforeLight + 1);

  emitOsThemeChange(false);
  emitOsThemeChange(true);
  assert.equal(posted.length, countBeforeLight + 1, 'OS theme changes must be ignored while pinned to light');

  // 5. Selecting explicit dark also pins and ignores OS theme changes.
  hi0Native.setTheme('dark');
  assert.equal(listeners.size, 0);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'dark' });
  const countAfterDark = posted.length;

  emitOsThemeChange(false);
  assert.equal(posted.length, countAfterDark, 'OS theme changes must be ignored while pinned to dark');

  // 6. Returning to system immediately syncs current OS light mode and resumes live tracking.
  hi0Native.setTheme('system');
  assert.equal(listeners.size, 1);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'system', resolved: 'light' });

  emitOsThemeChange(true);
  assert.deepEqual(posted.at(-1), { type: 'setTheme', theme: 'system', resolved: 'dark' });
});

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer, type InlineConfig, type ViteDevServer } from 'vite';

const DEFAULT_DEVTOOLS_TIMEOUT_MS = 20_000;
const TARGET_POLL_INTERVAL_MS = 100;

interface DevToolsTarget {
  type?: string;
  webSocketDebuggerUrl?: string;
}

interface LaunchHeadlessChromiumOptions {
  chromePath: string;
  url?: string;
  windowSize?: string;
  lang?: string;
  extraArgs?: string[];
  prefix?: string;
  timeoutMs?: number;
}

interface LaunchedChromium {
  pageWebSocketUrl: string;
  cleanup: () => void;
}

interface IsolatedViteServerOptions {
  root: string;
  prefix?: string;
  plugins?: InlineConfig['plugins'];
  optimizeDeps?: InlineConfig['optimizeDeps'];
}

interface IsolatedViteServer {
  baseUrl: string;
  close: () => Promise<void>;
}

function removeTempDirSafe(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // ignore transient races while Chrome helper processes or Vite watchers exit
  }
}

function formatChromeDiagnostic(
  message: string,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | null,
  stderrBuf: string,
): string {
  const statusParts: string[] = [];
  if (exitCode !== null) statusParts.push(`exit code ${exitCode}`);
  if (exitSignal !== null) statusParts.push(`signal ${exitSignal}`);
  const statusSuffix = statusParts.length > 0 ? ` (${statusParts.join(', ')})` : '';
  const trimmedStderr = stderrBuf.trim();
  const stderrSection = trimmedStderr ? `\nCaptured Chromium stderr:\n${trimmedStderr}` : '\nCaptured Chromium stderr: <empty>';
  return `${message}${statusSuffix}${stderrSection}`;
}

export function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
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
        if (existsSync(full)) {
          return full;
        }
      }
    }
  }

  return null;
}

export async function launchHeadlessChromium(
  options: LaunchHeadlessChromiumOptions,
): Promise<LaunchedChromium> {
  const {
    chromePath,
    url = 'about:blank',
    windowSize,
    lang,
    extraArgs = [],
    prefix = 'hi0-chromium-',
    timeoutMs = DEFAULT_DEVTOOLS_TIMEOUT_MS,
  } = options;

  const userDataDir = mkdtempSync(join(tmpdir(), prefix));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--no-first-run',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    ...(lang ? [`--lang=${lang}`] : []),
    ...(windowSize ? [`--window-size=${windowSize}`] : []),
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    url,
  ];

  const proc = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrBuf = '';
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let exited = false;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    const removeDir = () => removeTempDirSafe(userDataDir);
    if (!exited) {
      proc.once('exit', removeDir);
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
    }
    removeDir();
  };

  proc.stdout?.resume();
  proc.once('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  const deadline = Date.now() + timeoutMs;

  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr?.off('data', onStderr);
        proc.off('exit', onExit);
        proc.off('error', onError);
        fn();
      };

      const onStderr = (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          finish(() => resolve(match[1]));
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        finish(() =>
          reject(
            new Error(
              formatChromeDiagnostic(
                'Headless Chromium exited before DevTools became ready',
                exitCode,
                exitSignal,
                stderrBuf,
              ),
            ),
          ),
        );
      };

      const onError = (err: Error) => {
        finish(() =>
          reject(
            new Error(
              formatChromeDiagnostic(
                `Failed to spawn headless Chromium: ${err.message}`,
                exitCode,
                exitSignal,
                stderrBuf,
              ),
            ),
          ),
        );
      };

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              formatChromeDiagnostic(
                `Timed out after ${timeoutMs}ms waiting for headless Chromium DevTools endpoint`,
                exitCode,
                exitSignal,
                stderrBuf,
              ),
            ),
          ),
        );
      }, timeoutMs);

      proc.stderr?.on('data', onStderr);
      proc.once('exit', onExit);
      proc.once('error', onError);
    });

    // Keep draining stderr after readiness so the pipe never stalls.
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    const httpPort = new URL(wsUrl).port;
    let pageWebSocketUrl: string | null = null;
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(
          formatChromeDiagnostic(
            'Headless Chromium exited while waiting for a CDP page target',
            exitCode,
            exitSignal,
            stderrBuf,
          ),
        );
      }
      try {
        const res = await fetch(`http://127.0.0.1:${httpPort}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as DevToolsTarget[];
          const pageTarget = targets.find((t) => t.type === 'page' && Boolean(t.webSocketDebuggerUrl));
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWebSocketUrl = pageTarget.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry until deadline
      }
      await new Promise((resolve) => setTimeout(resolve, TARGET_POLL_INTERVAL_MS));
    }

    if (!pageWebSocketUrl) {
      throw new Error(
        formatChromeDiagnostic(
          `Timed out after ${timeoutMs}ms waiting for headless Chromium CDP page target on port ${httpPort}`,
          exitCode,
          exitSignal,
          stderrBuf,
        ),
      );
    }

    return { pageWebSocketUrl, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function startIsolatedViteServer(
  options: IsolatedViteServerOptions,
): Promise<IsolatedViteServer> {
  const { root, prefix = 'hi0-vite-cache-', plugins, optimizeDeps } = options;
  const cacheDir = mkdtempSync(join(tmpdir(), prefix));
  let vite: ViteDevServer | null = null;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      if (vite) {
        await vite.close();
      }
    } finally {
      removeTempDirSafe(cacheDir);
    }
  };

  try {
    vite = await createViteServer({
      root,
      cacheDir,
      logLevel: 'silent',
      ...(optimizeDeps ? { optimizeDeps } : {}),
      server: {
        port: 0,
        strictPort: false,
        host: '127.0.0.1',
      },
      ...(plugins ? { plugins } : {}),
    });
    await vite.listen();
    const addr = vite.httpServer?.address();
    if (!addr || typeof addr !== 'object') {
      throw new Error('Isolated Vite server did not expose a TCP address');
    }
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

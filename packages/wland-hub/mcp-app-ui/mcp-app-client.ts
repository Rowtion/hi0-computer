/**
 * Minimal SEP-1865 (MCP Apps) postMessage JSON-RPC 2.0 client and DOM theming helpers.
 *
 * Replaces `@modelcontextprotocol/ext-apps` in the inline Live Desktop HTML bundle so
 * `dist/mcp-app-live.html` stays lightweight (~10 KB instead of ~566 KB) while preserving
 * identical host protocol behavior across Antigravity, ChatGPT/Codex, and Claude Desktop.
 */

export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

export type McpUiTheme = 'light' | 'dark';
export type McpUiDisplayMode = 'inline' | 'fullscreen' | 'pip';
export type McpUiStyles = Record<string, string | undefined>;

export interface McpUiHostStyles {
  variables?: McpUiStyles;
  css?: { fonts?: string };
}

export interface McpUiHostContext {
  [key: string]: unknown;
  theme?: McpUiTheme;
  styles?: McpUiHostStyles;
  displayMode?: McpUiDisplayMode;
  availableDisplayModes?: McpUiDisplayMode[];
  locale?: string;
  timeZone?: string;
  userAgent?: string;
  platform?: 'web' | 'desktop' | 'mobile';
}

export interface McpUiHostCapabilities {
  [key: string]: unknown;
  openLinks?: Record<string, unknown>;
  serverTools?: { listChanged?: boolean };
  serverResources?: { listChanged?: boolean };
  logging?: Record<string, unknown>;
}

export interface McpAppInfo {
  name: string;
  version: string;
}

export interface McpAppCapabilities {
  availableDisplayModes?: McpUiDisplayMode[];
  tools?: { listChanged?: boolean };
  experimental?: Record<string, Record<string, unknown>>;
}

export interface MessageHostWindow {
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  innerWidth?: number;
  requestAnimationFrame?: (cb: () => void) => number;
}

export interface MessagePostTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface McpAppClientOptions {
  autoResize?: boolean;
  requestTimeoutMs?: number;
  win?: MessageHostWindow;
  parentWindow?: MessagePostTarget;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

interface InitializeResult {
  protocolVersion?: string;
  hostInfo?: McpAppInfo;
  hostCapabilities?: McpUiHostCapabilities;
  hostContext?: McpUiHostContext;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export function applyDocumentTheme(theme: McpUiTheme): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(
  styles: McpUiStyles,
  root: HTMLElement = document.documentElement,
): void {
  for (const [key, value] of Object.entries(styles)) {
    if (value !== undefined) {
      root.style.setProperty(key, value);
    }
  }
}

export class McpAppClient {
  private readonly appInfo: McpAppInfo;
  private readonly appCapabilities: McpAppCapabilities;
  private readonly autoResize: boolean;
  private readonly requestTimeoutMs: number;
  private readonly win: MessageHostWindow;
  private readonly parentWindow: MessagePostTarget;

  private connected = false;
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingRequest>();
  private hostCapabilities?: McpUiHostCapabilities;
  private hostInfo?: McpAppInfo;
  private hostContext?: McpUiHostContext;
  private stopResizeObserver?: () => void;

  public ontoolresult?: (result: Record<string, unknown>) => void;
  public onhostcontextchanged?: (ctx: McpUiHostContext) => void;

  private readonly handleMessage = (ev: MessageEvent): void => {
    if (ev.source !== this.parentWindow) return;
    const raw = ev.data;
    if (!raw || typeof raw !== 'object' || (raw as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
      return;
    }
    const msg = raw as JsonRpcMessage;

    // Response to an outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'JSON-RPC error') as Error & {
          code?: number;
          data?: unknown;
        };
        err.code = msg.error.code;
        if (msg.error.data !== undefined) err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming request from host
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
        this.post({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        this.post({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      }
      return;
    }

    // Incoming notification from host
    if (msg.id === undefined && typeof msg.method === 'string') {
      if (msg.method === 'ui/notifications/tool-result') {
        if (msg.params && typeof msg.params === 'object') {
          this.ontoolresult?.(msg.params as Record<string, unknown>);
        }
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        if (msg.params && typeof msg.params === 'object') {
          const patch = msg.params as McpUiHostContext;
          const prevStyles = this.hostContext?.styles;
          const mergedStyles = patch.styles
            ? {
                ...prevStyles,
                ...patch.styles,
                ...(patch.styles.variables
                  ? { variables: { ...prevStyles?.variables, ...patch.styles.variables } }
                  : {}),
              }
            : prevStyles;
          this.hostContext = {
            ...this.hostContext,
            ...patch,
            ...(mergedStyles !== undefined ? { styles: mergedStyles } : {}),
          };
          this.onhostcontextchanged?.(patch);
        }
      }
    }
  };

  constructor(
    appInfo: McpAppInfo,
    appCapabilities: McpAppCapabilities = {},
    options: McpAppClientOptions = {},
  ) {
    this.appInfo = appInfo;
    this.appCapabilities = appCapabilities;
    this.autoResize = options.autoResize ?? true;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.win = options.win ?? window;
    this.parentWindow = options.parentWindow ?? window.parent;
  }

  public getHostContext(): McpUiHostContext | undefined {
    return this.hostContext;
  }

  public getHostCapabilities(): McpUiHostCapabilities | undefined {
    return this.hostCapabilities;
  }

  public getHostVersion(): McpAppInfo | undefined {
    return this.hostInfo;
  }

  public async connect(): Promise<void> {
    if (this.connected) {
      throw new Error('McpAppClient is already connected. Call close() before connecting again.');
    }
    this.connected = true;
    this.win.addEventListener('message', this.handleMessage);

    try {
      const result = (await this.request('ui/initialize', {
        appInfo: this.appInfo,
        appCapabilities: this.appCapabilities,
        protocolVersion: MCP_APP_PROTOCOL_VERSION,
      })) as InitializeResult | undefined;

      if (!result || typeof result !== 'object') {
        throw new Error('Host sent invalid ui/initialize result');
      }

      this.hostCapabilities = result.hostCapabilities;
      this.hostInfo = result.hostInfo;
      this.hostContext = result.hostContext;

      this.notify('ui/notifications/initialized');

      if (this.autoResize) {
        this.stopResizeObserver = this.setupSizeChangedNotifications();
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  public close(): void {
    if (this.connected) {
      this.connected = false;
      this.win.removeEventListener('message', this.handleMessage);
    }
    if (this.stopResizeObserver) {
      this.stopResizeObserver();
      this.stopResizeObserver = undefined;
    }
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('McpAppClient closed'));
    }
  }

  public callServerTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.request('tools/call', params);
  }

  public openLink(params: { url: string }): Promise<{ isError?: boolean; [key: string]: unknown }> {
    return this.request('ui/open-link', params) as Promise<{
      isError?: boolean;
      [key: string]: unknown;
    }>;
  }

  public sendSizeChanged(params: { width?: number; height?: number }): void {
    this.notify('ui/notifications/size-changed', params);
  }

  private post(message: JsonRpcMessage): void {
    this.parentWindow.postMessage(message, '*');
  }

  private notify(method: string, params?: unknown): void {
    const msg: JsonRpcMessage =
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this.post(msg);
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    if (!this.connected) {
      return Promise.reject(new Error('McpAppClient is not connected'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(
            new Error(`JSON-RPC request "${method}" timed out after ${this.requestTimeoutMs}ms`),
          );
        }
      }, this.requestTimeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      const msg: JsonRpcMessage =
        params !== undefined
          ? { jsonrpc: '2.0', id, method, params }
          : { jsonrpc: '2.0', id, method };
      this.post(msg);
    });
  }

  private setupSizeChangedNotifications(): (() => void) | undefined {
    if (typeof ResizeObserver === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    let scheduled = false;
    let lastWidth = 0;
    let lastHeight = 0;
    const raf =
      this.win.requestAnimationFrame?.bind(this.win) ??
      (typeof requestAnimationFrame !== 'undefined'
        ? requestAnimationFrame
        : (cb: () => void) => setTimeout(cb, 0));

    const notifyResize = () => {
      if (scheduled || !this.connected) return;
      scheduled = true;
      raf(() => {
        scheduled = false;
        if (!this.connected) return;
        const root = document.documentElement;
        const prevHeight = root.style.height;
        root.style.height = 'max-content';
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevHeight;
        const width = Math.ceil(this.win.innerWidth ?? window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          this.sendSizeChanged({ width, height });
        }
      });
    };

    notifyResize();
    const observer = new ResizeObserver(notifyResize);
    observer.observe(document.documentElement);
    if (document.body) {
      observer.observe(document.body);
    }
    return () => observer.disconnect();
  }
}

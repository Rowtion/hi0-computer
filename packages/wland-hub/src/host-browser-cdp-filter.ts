export const HOST_BROWSER_HANDLED_CDP_EVENT_METHODS = [
  'Browser.downloadWillBegin',
  'Browser.downloadProgress',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.targetDestroyed',
  'Fetch.requestPaused',
  'Page.frameStartedLoading',
  'Page.frameStoppedLoading',
  'Page.loadEventFired',
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.screencastFrame',
  'Runtime.executionContextsCleared',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFailed',
  'Runtime.bindingCalled',
  'Page.javascriptDialogOpening',
] as const;

const HOST_BROWSER_HANDLED_CDP_EVENT_METHOD_SET: ReadonlySet<string> = new Set(
  HOST_BROWSER_HANDLED_CDP_EVENT_METHODS,
);

const CDP_EVENT_METHOD_SCAN_BYTES = 96;
const LEADING_CDP_METHOD_RE = /^\{\s*"method"\s*:\s*"([^"\\]+)"\s*[,}]/;

/**
 * Lightweight pre-filter for raw CDP WebSocket frames before full UTF-8 decoding
 * or `JSON.parse`. Inspects at most the first 96 bytes of single-chunk `Buffer`
 * frames for a leading `"method":"<name>"` property and returns `true` when the
 * method is guaranteed to be ignored by `HostBrowserManager.handleCdpEvent`.
 *
 * Non-`Buffer` frames (`Buffer[]`, `ArrayBuffer`, `string`), `id`-keyed command
 * responses, non-standard JSON key orderings, escaped method names, and non-object
 * payloads return `false` so callers always fall through to standard `JSON.parse`.
 */
export function shouldDropIgnoredRawCdpEventFrame(
  raw: Buffer | ArrayBuffer | Buffer[] | string,
): boolean {
  if (!Buffer.isBuffer(raw) || raw.length < 14 || raw[0] !== 0x7b /* '{' */) {
    return false;
  }

  const head = raw.toString('utf8', 0, Math.min(raw.length, CDP_EVENT_METHOD_SCAN_BYTES));
  const match = LEADING_CDP_METHOD_RE.exec(head);
  if (!match || !match[1]) {
    return false;
  }

  return !HOST_BROWSER_HANDLED_CDP_EVENT_METHOD_SET.has(match[1]);
}

import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import {
  normalizeHubNetworkError,
  parseHubJsonResponse,
  resolveHubErrorMessage,
} from '../src/lib/hub-response';

const cssLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssLoaderSource, 'utf8').toString('base64')}`);

const { formatBoundaryDiagnostics } = await import('../src/components/SurfaceErrorBoundary');

test('parseHubJsonResponse handles HTTP 502 HTML page without throwing SyntaxError', async () => {
  const htmlRes = new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
    status: 502,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

  const parsed = await parseHubJsonResponse<{ ok: boolean }>(htmlRes);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.status, 502);
  assert.equal(parsed.error.errorCode, 'HUB_UNAVAILABLE');
  assert.equal(parsed.error.retryable, true);
  assert.match(parsed.error.detail ?? '', /HTTP 502/);

  const enMsg = resolveHubErrorMessage(parsed.error, 'errors.api.uninstallPlanFailed', 'en');
  const zhMsg = resolveHubErrorMessage(parsed.error, 'errors.api.uninstallPlanFailed', 'zh-Hans');
  assert.ok(!/SyntaxError|<html>/i.test(enMsg));
  assert.ok(!/SyntaxError|<html>/i.test(zhMsg));
  assert.match(enMsg, /unavailable/i);
  assert.match(zhMsg, /不可用/);
});

test('parseHubJsonResponse handles malformed JSON body cleanly without throwing', async () => {
  const brokenRes = new Response('{"ok": false, broken', {
    status: 500,
    headers: { 'content-type': 'application/json' },
  });

  const parsed = await parseHubJsonResponse<{ ok: boolean }>(brokenRes);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.status, 500);
  assert.equal(parsed.error.errorCode, 'HUB_UNAVAILABLE');
  assert.equal(parsed.error.retryable, true);
});

test('parseHubJsonResponse extracts structured errorCode and retryable flags and maps to localized copy', async () => {
  const structuredRes = new Response(
    JSON.stringify({
      ok: false,
      errorCode: 'UPDATE_NOT_READY',
      error: 'No verified update is ready to apply',
      retryable: false,
    }),
    {
      status: 400,
      headers: { 'content-type': 'application/json' },
    },
  );

  const parsed = await parseHubJsonResponse<{ ok: boolean }>(structuredRes);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.status, 400);
  assert.equal(parsed.error.errorCode, 'UPDATE_NOT_READY');
  assert.equal(parsed.error.retryable, false);

  const enMsg = resolveHubErrorMessage(parsed.error, 'settings.update.errorApply', 'en');
  const zhMsg = resolveHubErrorMessage(parsed.error, 'settings.update.errorApply', 'zh-Hans');
  assert.match(enMsg, /verified update/i);
  assert.match(zhMsg, /已校验的更新包/);
});

test('parseHubJsonResponse returns parsed data for 200 OK JSON responses', async () => {
  const okRes = new Response(JSON.stringify({ ok: true, plan: { runtimeKind: 'docker' } }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

  const parsed = await parseHubJsonResponse<{ ok: boolean; plan: { runtimeKind: string } }>(okRes);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.data.plan.runtimeKind, 'docker');
});

test('resolveHubErrorMessage maps all system error codes in en and zh-Hans without leaking raw text', () => {
  const codes = [
    'HUB_UNAVAILABLE',
    'NETWORK_ERROR',
    'INVALID_RESPONSE',
    'UPDATE_UNSUPPORTED_RUNTIME',
    'UPDATE_NOT_READY',
    'UPDATE_APPLY_FAILED',
    'UNINSTALL_PLAN_FAILED',
    'UNINSTALL_IN_PROGRESS',
    'UNINSTALL_CONFIRM_REQUIRED',
    'UNINSTALL_PARTIAL_FAILURE',
    'UNINSTALL_FAILED',
  ] as const;

  const secretDetail = 'ENOENT: /Users/dev/secret/file.ts';
  for (const errorCode of codes) {
    const err = { status: 500, errorCode, retryable: true, detail: secretDetail };
    const enMsg = resolveHubErrorMessage(err, 'errors.api.uninstallFailed', 'en');
    const zhMsg = resolveHubErrorMessage(err, 'errors.api.uninstallFailed', 'zh-Hans');
    assert.ok(enMsg.length > 0 && !enMsg.includes(secretDetail), `en message leaked detail for ${errorCode}`);
    assert.ok(zhMsg.length > 0 && !zhMsg.includes(secretDetail), `zh message leaked detail for ${errorCode}`);
    assert.notEqual(enMsg, zhMsg, `expected distinct en/zh translations for ${errorCode}`);
  }
});

test('normalizeHubNetworkError and formatBoundaryDiagnostics produce structured diagnostic info', () => {
  const netErr = normalizeHubNetworkError(new TypeError('Failed to fetch'));
  assert.equal(netErr.status, 0);
  assert.equal(netErr.errorCode, 'NETWORK_ERROR');
  assert.equal(netErr.retryable, true);
  assert.match(netErr.detail ?? '', /TypeError: Failed to fetch/);

  const diag = formatBoundaryDiagnostics({
    surfaceName: 'SettingsModal',
    error: new Error('Simulated render boom'),
    componentStack: '\n    at SettingsModal\n    at App',
    timestamp: '2026-12-23T20:00:00.000Z',
  });
  assert.match(diag, /Surface: SettingsModal/);
  assert.match(diag, /Time: 2026-12-23T20:00:00\.000Z/);
  assert.match(diag, /Error: Error: Simulated render boom/);
  assert.match(diag, /Component stack:/);
  assert.match(diag, /at SettingsModal/);
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setMcpViewerTokenForTest } from '../src/lib/hub-auth';
import { hubMutate, normalizeMutationOutcome } from '../src/lib/hub-mutation';
import {
  answerManagedQuestionWithResult,
  getManagedAgentSnapshot,
  resetManagedAgentStoreForTest,
  sendManagedPrompt,
} from '../src/managed-agent/useManagedAgent';
import { t } from '../src/i18n';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('hubMutate parses success, HTTP errors, ok:false payloads, non-JSON bodies, validate failures, and network throws', async () => {
  setMcpViewerTokenForTest('viewer-tok-mutate');
  try {
    // 1. Success + X-Hi0-Viewer-Token preserved
    let capturedToken: string | null = null;
    const okResult = await hubMutate<{ ok: true; policy: { requireApprovalForMergePr: boolean } }>(
      '/api/connectors/policy',
      {
        init: {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requireApprovalForMergePr: true }),
        },
        fallbackError: 'Fallback save error',
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          capturedToken = headers.get('X-Hi0-Viewer-Token');
          return jsonResponse({ ok: true, policy: { requireApprovalForMergePr: true } }, 200);
        },
      },
    );
    assert.equal(okResult.ok, true);
    if (okResult.ok) {
      assert.equal(okResult.status, 200);
      assert.equal(okResult.data.policy.requireApprovalForMergePr, true);
    }
    assert.equal(capturedToken, 'viewer-tok-mutate');

    // 2. HTTP 500 with server JSON error
    const err500 = await hubMutate('/api/connectors/policy', {
      init: { method: 'PUT' },
      fallbackError: 'Fallback save error',
      fetchImpl: async () => jsonResponse({ ok: false, error: 'Database locked' }, 500),
    });
    assert.deepEqual(err500, { ok: false, error: 'Database locked', status: 500 });

    // 3. HTTP 400 with ok:false and server error
    const err400 = await hubMutate('/api/connectors/policy', {
      init: { method: 'PUT' },
      fallbackError: 'Fallback save error',
      fetchImpl: async () => jsonResponse({ ok: false, error: 'Invalid policy patch' }, 400),
    });
    assert.deepEqual(err400, { ok: false, error: 'Invalid policy patch', status: 400 });

    // 4. HTTP 200 with ok:false and no error field -> falls back to fallbackError
    const okFalse = await hubMutate('/api/connectors/github', {
      init: { method: 'DELETE' },
      fallbackError: 'Failed to disconnect integration',
      fetchImpl: async () => jsonResponse({ ok: false }, 200),
    });
    assert.deepEqual(okFalse, {
      ok: false,
      error: 'Failed to disconnect integration',
      status: 200,
    });

    // 5. HTTP 502 with HTML error page -> does not throw SyntaxError, uses fallbackError
    const html502 = await hubMutate('/api/connectors/slack', {
      init: { method: 'DELETE' },
      fallbackError: 'Failed to disconnect integration',
      fetchImpl: async () =>
        new Response('<html><body>502 Bad Gateway</body></html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        }),
    });
    assert.deepEqual(html502, {
      ok: false,
      error: 'Failed to disconnect integration',
      status: 502,
    });

    // 6. Custom payload validator fails on 200 -> returns ok:false with fallbackError
    const invalidShape = await hubMutate('/api/connectors/slack/manifest-url', {
      fallbackError: 'Unable to load integration status',
      validate: (d) =>
        Boolean(d && typeof d === 'object' && typeof (d as { manifestUrl?: unknown }).manifestUrl === 'string'),
      fetchImpl: async () => jsonResponse({ ok: true }, 200),
    });
    assert.deepEqual(invalidShape, {
      ok: false,
      error: 'Unable to load integration status',
      status: 200,
    });

    // 7. Network throw with message vs empty error
    const netErr = await hubMutate('/api/connectors/telegram/disconnect', {
      init: { method: 'POST' },
      fallbackError: 'Failed to disconnect integration',
      fetchImpl: async () => {
        throw new Error('Network unreachable');
      },
    });
    assert.deepEqual(netErr, { ok: false, error: 'Network unreachable', status: 0 });

    const emptyErr = await hubMutate('/api/connectors/telegram/disconnect', {
      init: { method: 'POST' },
      fallbackError: 'Failed to disconnect integration',
      fetchImpl: async () => {
        throw new Error('');
      },
    });
    assert.deepEqual(emptyErr, {
      ok: false,
      error: 'Failed to disconnect integration',
      status: 0,
    });

    // 8. Timeout behavior preserved from hubFetch
    const timeoutErr = await hubMutate('/api/connectors/approvals/apr_1/decide', {
      init: { method: 'POST', timeoutMs: 25 },
      fallbackError: 'Timed out',
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          // Node's AbortSignal.timeout uses an unref'd timer; keep the event loop alive until abort fires.
          const keepAlive = setTimeout(() => {
            reject(new Error('Expected hubFetch AbortSignal.timeout to fire'));
          }, 5_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(keepAlive);
              reject(init.signal?.reason ?? new Error('Aborted'));
            },
            { once: true },
          );
        }),
    });
    assert.equal(timeoutErr.ok, false);
    assert.equal(timeoutErr.status, 0);
  } finally {
    setMcpViewerTokenForTest(null);
  }
});

test('normalizeMutationOutcome handles HubMutationResult, boolean, and void outcomes', () => {
  assert.deepEqual(normalizeMutationOutcome({ ok: true, data: {}, status: 200 }, 'Fallback'), {
    ok: true,
  });
  assert.deepEqual(
    normalizeMutationOutcome({ ok: false, error: 'Approval expired', status: 410 }, 'Fallback'),
    { ok: false, error: 'Approval expired' },
  );
  assert.deepEqual(normalizeMutationOutcome({ ok: false }, 'Fallback'), {
    ok: false,
    error: 'Fallback',
  });
  assert.deepEqual(normalizeMutationOutcome(false, 'Fallback'), {
    ok: false,
    error: 'Fallback',
  });
  assert.deepEqual(normalizeMutationOutcome(true, 'Fallback'), { ok: true });
  assert.deepEqual(normalizeMutationOutcome(undefined, 'Fallback'), { ok: true });
});

test('answerManagedQuestionWithResult records lastError on HTTP/ok:false/network failures and clears on success', async () => {
  resetManagedAgentStoreForTest();
  try {
    // Seed an active session with a pending question via sendManagedPrompt
    const seedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/managed/sessions') && !url.includes('/answer')) {
        return jsonResponse({
          ok: true,
          session: {
            id: 'sess_q_err',
            title: 'Clarification test',
            status: 'waiting_question',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            messageCount: 1,
            pendingQuestion: {
              requestId: 'rq_fail_1',
              sessionId: 'sess_q_err',
              createdAt: 1_700_000_000_000,
              questions: [
                {
                  id: 'q1',
                  question: 'Choose deployment target',
                  options: [{ id: 'prod', label: 'Production' }],
                },
              ],
            },
          },
        });
      }
      return jsonResponse({ ok: true });
    };

    await sendManagedPrompt('Deploy app', 'prompt', { fetchImpl: seedFetch });

    // 1. HTTP 500 with server error message
    const res500 = await answerManagedQuestionWithResult(
      'rq_fail_1',
      { q1: 'Production' },
      'answered',
      {
        sessionId: 'sess_q_err',
        fetchImpl: async () => jsonResponse({ ok: false, error: 'Session runner crashed' }, 500),
      },
    );
    assert.deepEqual(res500, { ok: false, error: 'Session runner crashed', status: 500 });
    assert.equal(getManagedAgentSnapshot().lastError, 'Session runner crashed');
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_q_err')?.pendingQuestion
        ?.requestId,
      'rq_fail_1',
    );

    // 2. HTTP 200 with ok:false and server error message
    const resOkFalse = await answerManagedQuestionWithResult(
      'rq_fail_1',
      { q1: 'Production' },
      'answered',
      {
        sessionId: 'sess_q_err',
        fetchImpl: async () => jsonResponse({ ok: false, error: 'Question already expired' }, 200),
      },
    );
    assert.deepEqual(resOkFalse, { ok: false, error: 'Question already expired', status: 200 });
    assert.equal(getManagedAgentSnapshot().lastError, 'Question already expired');

    // 3. Network failure via answerManagedQuestionWithResult
    const resNet = await answerManagedQuestionWithResult(
      'rq_fail_1',
      { q1: 'Production' },
      'answered',
      {
        sessionId: 'sess_q_err',
        fetchImpl: async () => {
          throw new Error('Failed to connect to Hub');
        },
      },
    );
    assert.deepEqual(resNet, { ok: false, error: 'Failed to connect to Hub', status: 0 });
    assert.equal(getManagedAgentSnapshot().lastError, 'Failed to connect to Hub');

    // 4. Retry succeeds -> clears lastError and pendingQuestion
    const resOk = await answerManagedQuestionWithResult(
      'rq_fail_1',
      { q1: 'Production' },
      'answered',
      {
        sessionId: 'sess_q_err',
        fetchImpl: async () => jsonResponse({ ok: true }, 200),
      },
    );
    assert.equal(resOk.ok, true);
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_q_err')?.pendingQuestion,
      null,
    );
  } finally {
    resetManagedAgentStoreForTest();
  }
});

test('ConnectorsSettingsSection, NeedsYouTray, ManagedQuestionCard, App, and SpatialTaskWindowCard wire shared mutation rollback and inline error feedback', () => {
  const connectorsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ConnectorsSettingsSection.tsx'),
    'utf8',
  );
  // Policy toggle snapshots previousPolicy and rolls back on !result.ok
  assert.match(connectorsSrc, /const previousPolicy = policy;/);
  assert.match(connectorsSrc, /setPolicy\(previousPolicy\);/);
  // All 5 connector mutations route through hubMutate
  const hubMutateCalls = connectorsSrc.match(/await hubMutate\b/g) ?? [];
  assert.ok(
    hubMutateCalls.length >= 5,
    `Expected >= 5 hubMutate calls in ConnectorsSettingsSection.tsx, found ${hubMutateCalls.length}`,
  );
  // Approval row renders inline Alert
  assert.match(connectorsSrc, /approvalErrors\[item\.id\]/);

  const traySrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/NeedsYouTray.tsx'),
    'utf8',
  );
  assert.match(traySrc, /normalizeMutationOutcome/);
  assert.match(traySrc, /<ClarifyingQuestionForm\b/);
  assert.match(traySrc, /<Alert[\s\S]*?title=\{cardError\}/);
  assert.match(traySrc, /isTrustedPhysicalEvent\(ev\)/);

  const qCardSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedQuestionCard.tsx'),
    'utf8',
  );
  assert.match(qCardSrc, /<ClarifyingQuestionForm\b/);

  const qFormSrc = readFileSync(
    resolve(consoleRoot, 'src/components/ClarifyingQuestionForm.tsx'),
    'utf8',
  );
  assert.match(qFormSrc, /normalizeMutationOutcome/);
  assert.match(qFormSrc, /if \(!outcome\.ok\) \{\s*setErrorMessage\(outcome\.error\);\s*return;\s*\}/);
  assert.match(qFormSrc, /setSelectedByQ\(\{\}\);\s*setFreeformByQ\(\{\}\);/);
  assert.match(qFormSrc, /<Alert[\s\S]*?title=\{errorMessage\}/);
  assert.match(qFormSrc, /isTrustedPhysicalEvent\(ev\)/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /pendingApprovals:\s*approvalsState\.pendingApprovals/);
  assert.match(appSrc, /onDecideApproval:\s*handleDecideApproval/);
  assert.match(appSrc, /decideApprovalWithResult\(/);

  const spatialSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpatialTaskWindowCard.tsx'),
    'utf8',
  );
  assert.match(spatialSrc, /decidingApprovalId=\{task\.decidingApprovalId \?\? null\}/);
  assert.match(spatialSrc, /pendingApprovals=\{task\.pendingApprovals \?\? \[\]\}/);
  assert.match(spatialSrc, /onDecideApproval=\{task\.onDecideApproval\}/);

  // Verify localized fallback strings resolve in both locales
  for (const locale of ['en', 'zh-Hans'] as const) {
    assert.ok(t('settings.connectors.disconnectError', undefined, locale).trim().length > 0);
    assert.ok(t('settings.connectors.approvals.decideError', undefined, locale).trim().length > 0);
    assert.ok(t('managed.question.submitError', undefined, locale).trim().length > 0);
    assert.ok(t('drawer.needsYou.approvalError', undefined, locale).trim().length > 0);
  }
});

test('hubMutate supports method/json shorthand, header preservation, function/default fallbackError, onErrorPayload, and refreshTokenOn401', async () => {
  setMcpViewerTokenForTest('viewer-tok-shorthand');
  try {
    // 1. method + json shorthand sets Content-Type: application/json and preserves custom init.headers + viewer token
    let capturedMethod: string | undefined;
    let capturedBody: unknown;
    let capturedContentType: string | null = null;
    let capturedCustomHeader: string | null = null;
    let capturedToken: string | null = null;
    const okRes = await hubMutate<{ ok: true; saved: boolean }>('/api/example', {
      method: 'PATCH',
      json: { enabled: true },
      init: { headers: { 'X-Custom-Header': 'yes' } },
      fetchImpl: async (_input, init) => {
        capturedMethod = init?.method;
        capturedBody = init?.body;
        const headers = new Headers(init?.headers);
        capturedContentType = headers.get('Content-Type');
        capturedCustomHeader = headers.get('X-Custom-Header');
        capturedToken = headers.get('X-Hi0-Viewer-Token');
        return jsonResponse({ ok: true, saved: true }, 200);
      },
    });
    assert.deepEqual(okRes, { ok: true, data: { ok: true, saved: true }, status: 200 });
    assert.equal(capturedMethod, 'PATCH');
    assert.equal(capturedBody, JSON.stringify({ enabled: true }));
    assert.equal(capturedContentType, 'application/json');
    assert.equal(capturedCustomHeader, 'yes');
    assert.equal(capturedToken, 'viewer-tok-shorthand');

    // 2. Default fallbackError uses `HTTP <status>` for HTTP errors and 'Network error' for empty throws
    const defaultHttp = await hubMutate('/api/example', {
      method: 'POST',
      fetchImpl: async () => new Response('', { status: 503 }),
    });
    assert.deepEqual(defaultHttp, { ok: false, error: 'HTTP 503', status: 503 });

    const defaultNet = await hubMutate('/api/example', {
      method: 'POST',
      fetchImpl: async () => {
        throw new Error('');
      },
    });
    assert.deepEqual(defaultNet, { ok: false, error: 'Network error', status: 0 });

    // 3. Function fallbackError receives HTTP status
    const fnFallback = await hubMutate('/api/example', {
      method: 'DELETE',
      fallbackError: (status) => `Failed with ${status}`,
      fetchImpl: async () => new Response('', { status: 404 }),
    });
    assert.deepEqual(fnFallback, { ok: false, error: 'Failed with 404', status: 404 });

    // 4. onErrorPayload receives parsed error payload record + status
    let capturedRecord: Record<string, unknown> | null = null;
    let capturedStatus = -1;
    const payloadErr = await hubMutate('/api/example', {
      method: 'POST',
      json: { key: 'bad' },
      fallbackError: 'Save failed',
      onErrorPayload: (record, status) => {
        capturedRecord = record;
        capturedStatus = status;
      },
      fetchImpl: async () =>
        jsonResponse({ ok: false, code: 'INVALID_KEY', error: 'Bad key' }, 422),
    });
    assert.deepEqual(payloadErr, { ok: false, error: 'Bad key', status: 422 });
    assert.deepEqual(capturedRecord, { ok: false, code: 'INVALID_KEY', error: 'Bad key' });
    assert.equal(capturedStatus, 422);

    // 5. refreshTokenOn401 invokes host token refresh on HTTP 401
    const origWindow = (globalThis as { window?: unknown }).window;
    const postedMessages: unknown[] = [];
    const fakeParent = {
      postMessage: (msg: unknown) => {
        postedMessages.push(msg);
      },
    };
    const fakeWin = {
      parent: fakeParent,
      location: { search: '?mcp_embed=1' },
    };
    (globalThis as { window?: unknown }).window = fakeWin;
    try {
      const unauth = await hubMutate('/api/managed/sessions/s1', {
        method: 'PATCH',
        json: { title: 'New' },
        refreshTokenOn401: true,
        fetchImpl: async () => jsonResponse({ ok: false, error: 'Unauthorized' }, 401),
      });
      assert.deepEqual(unauth, { ok: false, error: 'Unauthorized', status: 401 });
      assert.equal(postedMessages.length, 1);
      assert.deepEqual(postedMessages[0], { type: 'hi0-mcp-token-expired' });
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  } finally {
    setMcpViewerTokenForTest(null);
  }
});

test('static regression: no raw hubFetch JSON mutations exist outside hub-mutation.ts and explicit binary allowlist, and artifact-api uses hubMutate', () => {
  const srcRoot = resolve(consoleRoot, 'src');
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = resolve(dir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath, out);
      } else if (/\.(ts|tsx)$/.test(ent.name)) {
        out.push(fullPath);
      }
    }
    return out;
  };

  // Explicit binary/streaming mutation allowlist:
  // DataBackupSettingsSection.tsx POST /api/system/backup/export reads res.blob() + Content-Disposition.
  const ALLOWLIST: ReadonlyArray<{ relPath: string; pathSnippet: string }> = [
    {
      relPath: 'settings/DataBackupSettingsSection.tsx',
      pathSnippet: '/api/system/backup/export',
    },
  ];

  const violations: string[] = [];
  for (const filePath of walk(srcRoot)) {
    const relPath = relative(srcRoot, filePath).replace(/\\/g, '/');
    if (relPath === 'lib/hub-mutation.ts') continue;
    const src = readFileSync(filePath, 'utf8');
    const re = /\bhubFetch\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(src)) !== null) {
      const windowSlice = src.slice(match.index, match.index + 400);
      if (!/method\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i.test(windowSlice)) {
        continue;
      }
      const isAllowlisted = ALLOWLIST.some(
        (entry) => entry.relPath === relPath && windowSlice.includes(entry.pathSnippet),
      );
      if (!isAllowlisted) {
        const line = src.slice(0, match.index).split('\n').length;
        violations.push(`${relPath}:${line}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found raw hubFetch mutations outside hub-mutation.ts and binary allowlist: ${violations.join(', ')}`,
  );

  // Verify artifact-api.ts delegates to hubMutate and deleted its duplicated helpers
  const artifactApiSrc = readFileSync(resolve(srcRoot, 'artifacts/artifact-api.ts'), 'utf8');
  assert.match(artifactApiSrc, /import\s*\{[^}]*\bhubMutate\b[^}]*\}\s*from\s*'\.\.\/lib\/hub-mutation'/);
  assert.doesNotMatch(artifactApiSrc, /\bfunction\s+makeHttpError\b/);
  assert.doesNotMatch(artifactApiSrc, /\bfunction\s+makeNetworkError\b/);
  assert.doesNotMatch(artifactApiSrc, /\bfunction\s+safeHubFetch\b/);
  assert.doesNotMatch(artifactApiSrc, /\bhubFetch\s*\(/);
});

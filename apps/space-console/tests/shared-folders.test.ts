import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addLinkedFolder,
  listLinkedFolders,
  removeLinkedFolder,
  updateLinkedFolder,
  type LinkedHostFolder,
} from '../src/settings/space-types';

function withMockedFetch<T>(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { origin: 'http://127.0.0.1:1108', search: '' },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(input, init)) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  });
}

test('listLinkedFolders returns persisted mounts from GET /api/space/linked-folders', async () => {
  const sample: LinkedHostFolder[] = [
    {
      id: 'api-service',
      name: 'api-service',
      hostPath: '/Users/dev/Projects/api-service',
      mountName: 'api-service',
      addedAt: '2026-01-01T00:00:00.000Z',
      addedBy: 'user',
    },
    {
      id: 'billing-docs',
      name: 'billing-docs',
      hostPath: '/Users/dev/Documents/billing-docs',
      mountName: 'billing-docs',
      readOnly: true,
      addedAt: '2026-01-02T00:00:00.000Z',
      addedBy: 'Claude Code',
    },
  ];

  await withMockedFetch(
    (input, init) => {
      assert.equal(String(input), '/api/space/linked-folders');
      assert.equal(init?.method ?? 'GET', 'GET');
      return new Response(JSON.stringify({ ok: true, linkedFolders: sample }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    async () => {
      const res = await listLinkedFolders();
      assert.equal(res.ok, true);
      assert.deepEqual(res.linkedFolders, sample);
    },
  );
});

test('addLinkedFolder posts hostPath, optional name, and readOnly flag and surfaces errors', async () => {
  await withMockedFetch(
    (input, init) => {
      assert.equal(String(input), '/api/space/linked-folders');
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.deepEqual(body, {
        hostPath: '/Users/dev/Work/design-system',
        name: 'design-system',
        readOnly: true,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          reloaded: true,
          containerPath: '/projects/design-system',
          folder: {
            id: 'design-system',
            name: 'design-system',
            hostPath: '/Users/dev/Work/design-system',
            mountName: 'design-system',
            readOnly: true,
            addedAt: '2026-01-03T00:00:00.000Z',
            addedBy: 'user',
          },
          linkedFolders: [
            {
              id: 'design-system',
              name: 'design-system',
              hostPath: '/Users/dev/Work/design-system',
              mountName: 'design-system',
              readOnly: true,
              addedAt: '2026-01-03T00:00:00.000Z',
              addedBy: 'user',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    async () => {
      const res = await addLinkedFolder({
        hostPath: '/Users/dev/Work/design-system',
        name: ' design-system ',
        readOnly: true,
      });
      assert.equal(res.ok, true);
      assert.equal(res.reloaded, true);
      assert.equal(res.folder?.readOnly, true);
    },
  );

  await withMockedFetch(
    () =>
      new Response(JSON.stringify({ ok: false, error: 'Host folder does not exist' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    async () => {
      const res = await addLinkedFolder({ hostPath: '/nonexistent' });
      assert.equal(res.ok, false);
      assert.equal(res.error, 'Host folder does not exist');
    },
  );
});

test('updateLinkedFolder sends PATCH /api/space/linked-folders/:id and removeLinkedFolder sends DELETE', async () => {
  await withMockedFetch(
    (input, init) => {
      assert.equal(String(input), '/api/space/linked-folders/design-system');
      assert.equal(init?.method, 'PATCH');
      assert.deepEqual(JSON.parse(String(init?.body)), { readOnly: false });
      return new Response(
        JSON.stringify({
          ok: true,
          changed: true,
          reloaded: true,
          folder: {
            id: 'design-system',
            name: 'design-system',
            hostPath: '/Users/dev/Work/design-system',
            mountName: 'design-system',
            addedAt: '2026-01-03T00:00:00.000Z',
            addedBy: 'user',
          },
          linkedFolders: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    async () => {
      const res = await updateLinkedFolder('design-system', { readOnly: false });
      assert.equal(res.ok, true);
      assert.equal(res.reloaded, true);
      assert.equal(res.folder?.readOnly, undefined);
    },
  );

  await withMockedFetch(
    (input, init) => {
      assert.equal(String(input), '/api/space/linked-folders/billing%20docs');
      assert.equal(init?.method, 'DELETE');
      return new Response(
        JSON.stringify({
          ok: true,
          changed: true,
          reloaded: true,
          linkedFolders: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    async () => {
      const res = await removeLinkedFolder('billing docs');
      assert.equal(res.ok, true);
      assert.equal(res.reloaded, true);
      assert.deepEqual(res.linkedFolders, []);
    },
  );
});

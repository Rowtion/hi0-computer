import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatUploadLimit,
  hasDraggedFiles,
  uploadSpaceFile,
  uploadSpaceFiles,
} from '../src/lib/space-upload';
import { setMcpViewerTokenForTest } from '../src/lib/hub-auth';

test('hasDraggedFiles returns true only when DataTransfer.types includes Files', () => {
  assert.equal(hasDraggedFiles(null), false);
  assert.equal(hasDraggedFiles(undefined), false);
  assert.equal(hasDraggedFiles({ types: ['text/plain'] } as unknown as DataTransfer), false);
  assert.equal(hasDraggedFiles({ types: ['text/uri-list', 'Files'] } as unknown as DataTransfer), true);
});

test('formatUploadLimit formats bytes, KB, and MB cleanly', () => {
  assert.equal(formatUploadLimit(512), '512 bytes');
  assert.equal(formatUploadLimit(2048), '2 KB');
  assert.equal(formatUploadLimit(50 * 1024 * 1024), '50 MB');
});

test('uploadSpaceFile sends raw binary octet-stream with viewer token and handles 413', async () => {
  setMcpViewerTokenForTest('viewer-tok-123');
  try {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      if (url.includes('huge.csv')) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: 'File exceeds maximum allowed size of 50 MB',
            maxBytes: 50 * 1024 * 1024,
          }),
          { status: 413, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          name: 'sales.csv',
          relPath: 'input/sales.csv',
          path: '/workspace/input/sales.csv',
          size: 11,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const okFile = new File(['a,b\n1,2\n3,4'], 'sales.csv', { type: 'text/csv' });
    const okRes = await uploadSpaceFile(okFile, mockFetch);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.file.path, '/workspace/input/sales.csv');
      assert.equal(okRes.file.name, 'sales.csv');
    }

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, '/api/space/upload?filename=sales.csv');
    const hdrs = new Headers(calls[0]?.init?.headers);
    assert.equal(hdrs.get('Content-Type'), 'application/octet-stream');
    assert.equal(hdrs.get('X-Hi0-Filename'), 'sales.csv');
    assert.equal(hdrs.get('X-Hi0-Viewer-Token'), 'viewer-tok-123');

    const bigFile = new File(['x'], 'huge.csv');
    const batch = await uploadSpaceFiles([okFile, bigFile], { fetchImpl: mockFetch });
    assert.equal(batch.uploaded.length, 1);
    assert.equal(batch.failed.length, 1);
    assert.equal(batch.failed[0]?.status, 413);
    assert.equal(batch.failed[0]?.maxBytes, 50 * 1024 * 1024);
  } finally {
    setMcpViewerTokenForTest(null);
  }
});

test('uploadSpaceFile passes dir query param and X-Hi0-Target-Dir header only when targetDir is provided', async () => {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(
      JSON.stringify({
        ok: true,
        name: 'chart.csv',
        relPath: 'data/q4/chart.csv',
        path: '/workspace/data/q4/chart.csv',
        size: 5,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const file = new File(['hello'], 'chart.csv', { type: 'text/csv' });
  const targeted = await uploadSpaceFile(file, {
    fetchImpl: mockFetch,
    targetDir: 'data/q4',
  });
  assert.equal(targeted.ok, true);
  assert.equal(calls[0]?.url, '/api/space/upload?filename=chart.csv&dir=data%2Fq4');
  assert.equal(calls[0]?.headers.get('X-Hi0-Target-Dir'), 'data%2Fq4');

  await uploadSpaceFiles([file], { fetchImpl: mockFetch });
  assert.equal(calls[1]?.url, '/api/space/upload?filename=chart.csv');
  assert.equal(calls[1]?.headers.get('X-Hi0-Target-Dir'), null);
});

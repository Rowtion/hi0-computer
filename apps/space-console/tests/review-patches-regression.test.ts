import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('PATCH-01: index.html CSP frame-src allows http://*.devport.localhost:* and removes retired hi0.localhost', () => {
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'index.html must define a Content-Security-Policy meta tag');
  const csp = cspMatch[1]!;

  assert.equal(csp.includes('hi0.localhost'), false, 'CSP must not allow retired hi0.localhost origins');
  const frameSrcMatch = csp.match(/frame-src\s+([^;]+)/i);
  assert.ok(frameSrcMatch, 'CSP must include frame-src');
  assert.ok(
    frameSrcMatch[1]!.includes('http://*.devport.localhost:*'),
    `frame-src must allow http://*.devport.localhost:* (got: ${frameSrcMatch[1]})`,
  );
});

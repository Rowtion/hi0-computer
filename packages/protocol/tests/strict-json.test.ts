import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseStrictControlJson,
  StrictJsonError,
} from '../src/strict-json.js';

test('parseStrictControlJson parses valid nested control payloads', () => {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'hi0_execute',
      arguments: {
        code: 'print("hello \\"world\\"")',
        flags: [true, false, null, 42, -3.14],
      },
    },
  });
  const parsed = parseStrictControlJson<Record<string, unknown>>(payload, { requireObject: true });
  assert.equal(parsed.method, 'tools/call');
  assert.equal((parsed.params as Record<string, unknown>).name, 'hi0_execute');
});

test('parseStrictControlJson rejects exact duplicate keys at top level and nested objects', () => {
  assert.throws(
    () => parseStrictControlJson('{"tool":"hi0_search","tool":"shell_exec"}'),
    (err: unknown) =>
      err instanceof StrictJsonError &&
      err.code === 'STRICT_JSON_DUPLICATE_KEY' &&
      err.statusCode === 400,
  );

  assert.throws(
    () => parseStrictControlJson('{"params":{"a":1,"b":{"x":1,"x":2}}}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_DUPLICATE_KEY',
  );

  // Escaped key that decodes to the same exact key must also be rejected
  assert.throws(
    () => parseStrictControlJson('{"tool":"a","\\u0074ool":"b"}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_DUPLICATE_KEY',
  );
});

test('parseStrictControlJson rejects case-colliding security-sensitive keys', () => {
  assert.throws(
    () => parseStrictControlJson('{"tool":"hi0_search","Tool":"shell_exec"}'),
    (err: unknown) =>
      err instanceof StrictJsonError &&
      err.code === 'STRICT_JSON_KEY_CASE_COLLISION' &&
      err.statusCode === 400,
  );

  assert.throws(
    () => parseStrictControlJson('{"method":"ping","METHOD":"tools/call"}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_KEY_CASE_COLLISION',
  );

  // Non-security keys differing in case are allowed by default unless rejectAllCaseCollisions is set
  const ok = parseStrictControlJson<Record<string, number>>('{"foo":1,"FOO":2}');
  assert.equal(ok.foo, 1);
  assert.equal(ok.FOO, 2);

  assert.throws(
    () => parseStrictControlJson('{"foo":1,"FOO":2}', { rejectAllCaseCollisions: true }),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_KEY_CASE_COLLISION',
  );
});

test('parseStrictControlJson rejects literal and escaped NUL bytes', () => {
  assert.throws(
    () => parseStrictControlJson('{"path":"/workspace/a\u0000.txt"}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_NULL_BYTE',
  );

  assert.throws(
    () => parseStrictControlJson('{"path":"/workspace/a\\u0000.txt"}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_NULL_BYTE',
  );
});

test('parseStrictControlJson enforces maxDepth before JSON.parse and maxBytes', () => {
  const deep = `${'['.repeat(33)}1${']'.repeat(33)}`;
  assert.throws(
    () => parseStrictControlJson(deep, { maxDepth: 32 }),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_MAX_DEPTH',
  );

  const okDepth = `${'{"a":'.repeat(32)}1${'}'.repeat(32)}`;
  assert.ok(parseStrictControlJson(okDepth, { maxDepth: 32 }));

  assert.throws(
    () => parseStrictControlJson('{"a":"1234567890"}', { maxBytes: 8 }),
    (err: unknown) =>
      err instanceof StrictJsonError &&
      err.code === 'STRICT_JSON_TOO_LARGE' &&
      err.statusCode === 413,
  );
});

test('parseStrictControlJson enforces requireObject and rejects malformed JSON', () => {
  assert.throws(
    () => parseStrictControlJson('[1,2,3]', { requireObject: true }),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_NOT_OBJECT',
  );

  assert.throws(
    () => parseStrictControlJson('{"a": 1,}'),
    (err: unknown) =>
      err instanceof StrictJsonError && err.code === 'STRICT_JSON_SYNTAX',
  );
});

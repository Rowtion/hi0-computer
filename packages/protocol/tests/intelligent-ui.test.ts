import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HI0_UI_ALLOWED_INTENTS,
  cleanStateKey,
  compileStreamingHi0Ui,
  createStreamingHi0UiCompiler,
  evaluateHi0UiExpression,
  formatHi0UiNumber,
  isValidHi0UiActionUrl,
  normalizeHi0UiDocument,
  normalizeHi0UiNode,
  repairPartialHi0UiJson,
} from '../src/intelligent-ui.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('packages/protocol/src/intelligent-ui.ts has zero runtime imports and zero eval/Function usage', () => {
  const src = readFileSync(resolve(__dirname, '../src/intelligent-ui.ts'), 'utf8');
  assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\b/);
  assert.doesNotMatch(src, /^\s*import\s+/m);
  assert.doesNotMatch(src, /\brequire\s*\(/);
});

test('@hi0/protocol/intelligent-ui subpath resolves and exports the shared compiler API', async () => {
  const subpath = await import('@hi0/protocol/intelligent-ui');
  assert.equal(subpath.compileStreamingHi0Ui, compileStreamingHi0Ui);
  assert.equal(subpath.createStreamingHi0UiCompiler, createStreamingHi0UiCompiler);
  assert.equal(subpath.evaluateHi0UiExpression, evaluateHi0UiExpression);
  assert.equal(subpath.normalizeHi0UiDocument, normalizeHi0UiDocument);
  assert.equal(subpath.normalizeHi0UiNode, normalizeHi0UiNode);
  assert.equal(subpath.repairPartialHi0UiJson, repairPartialHi0UiJson);
  assert.equal(subpath.formatHi0UiNumber, formatHi0UiNumber);
  assert.equal(subpath.isValidHi0UiActionUrl, isValidHi0UiActionUrl);
  assert.equal(subpath.cleanStateKey, cleanStateKey);
  assert.deepEqual([...subpath.HI0_UI_ALLOWED_INTENTS], [...HI0_UI_ALLOWED_INTENTS]);
});

test('compileStreamingHi0Ui auto-closes every character prefix monotonically without throwing', () => {
  const fullPayload = JSON.stringify(
    {
      id: 'protocol-stream-test',
      title: 'Cluster Cost Simulator',
      subtitle: 'Live projections',
      badge: 'INTERACTIVE',
      initialState: { replicas: 4, spot: true },
      root: {
        type: 'stack',
        gap: 'md',
        children: [
          {
            type: 'metric',
            label: 'Monthly Spend',
            expression: 'replicas * (spot ? 42.5 : 85)',
            format: 'currency',
            tone: 'info',
          },
          {
            type: 'slider',
            stateKey: 'replicas',
            label: 'Worker Replicas',
            min: 1,
            max: 32,
            step: 1,
            defaultValue: 4,
          },
          {
            type: 'toggle',
            stateKey: 'spot',
            label: 'Spot Pool',
            defaultValue: true,
          },
        ],
      },
    },
    null,
    2,
  );

  let maxChildren = 0;
  for (let i = 1; i < fullPayload.length; i += 1) {
    const res = compileStreamingHi0Ui(fullPayload.slice(0, i), { fenceClosed: false });
    assert.equal(res.streaming, true);
    if (res.ok && res.document && res.document.root.type === 'stack') {
      assert.ok(res.document.root.children.length >= maxChildren);
      maxChildren = res.document.root.children.length;
    }
  }
  assert.equal(maxChildren, 3);

  const finalRes = compileStreamingHi0Ui(fullPayload, { fenceClosed: true });
  assert.equal(finalRes.ok, true);
  assert.equal(finalRes.streaming, false);
  assert.equal(finalRes.document?.id, 'protocol-stream-test');
});

test('repairPartialHi0UiJson handles fenced partial JSON, trailing commas, and partial primitives', () => {
  const repaired = repairPartialHi0UiJson(
    '```hi0-ui\n{"id":"r1","title":"Demo","root":{"type":"stack","children":[{"type":"metric","label":"CPU","value":42,',
  );
  assert.ok(repaired);
  const parsed = JSON.parse(repaired);
  assert.equal(parsed.id, 'r1');
  assert.equal(parsed.root.children[0].value, 42);
});

test('evaluateHi0UiExpression evaluates safe math/ternary expressions and rejects injection payloads', () => {
  const state = { price: 49, seats: 12, annual: true, discountPct: '15', tasks: ['a', 'b', 'c'] };
  assert.equal(
    evaluateHi0UiExpression('price * seats * (annual ? (1 - discountPct / 100) : 1)', state),
    49 * 12 * 0.85,
  );
  assert.equal(evaluateHi0UiExpression('round(tasks / 5 * 100, 1)', state), 60);
  assert.equal(evaluateHi0UiExpression('clamp(seats * 10, 0, 100)', state), 100);
  assert.equal(evaluateHi0UiExpression('100 / 0', state), 0);

  for (const bad of [
    '__proto__',
    'constructor',
    'prototype',
    'price.toString()',
    'tasks[0]',
    'globalThis',
    'Function("return 1")()',
    'eval(1)',
    'price = 999',
    '1; 2',
  ]) {
    assert.equal(evaluateHi0UiExpression(bad, state), null, `Expected null for ${bad}`);
  }
});

test('formatHi0UiNumber, cleanStateKey, isValidHi0UiActionUrl, and normalizeHi0UiNode enforce schema contracts', () => {
  assert.equal(formatHi0UiNumber(1234.5, { format: 'currency' }), '$1,235');
  assert.equal(formatHi0UiNumber(1234.5, { format: 'currency', decimals: 2 }), '$1,234.50');
  assert.equal(formatHi0UiNumber(-42, { format: 'currency', decimals: 0 }), '-$42');
  assert.equal(formatHi0UiNumber(85.2, { format: 'percent', decimals: 1 }), '85.2%');

  assert.equal(cleanStateKey('valid_key-1'), 'valid_key-1');
  assert.equal(cleanStateKey('__proto__'), undefined);
  assert.equal(cleanStateKey('constructor'), undefined);
  assert.equal(cleanStateKey('1invalid'), undefined);

  assert.equal(isValidHi0UiActionUrl('https://hi0.app/docs'), true);
  assert.equal(isValidHi0UiActionUrl('javascript:alert(1)'), false);
  assert.equal(isValidHi0UiActionUrl('data:text/html,<script>alert(1)</script>'), false);

  assert.equal(
    normalizeHi0UiNode({
      type: 'action-button',
      label: 'Bad URL',
      intent: 'open_url',
      url: 'javascript:alert(1)',
    }),
    null,
  );
  const validBtn = normalizeHi0UiNode({
    type: 'action-button',
    label: 'Docs',
    intent: 'open_url',
    url: 'https://hi0.app/docs',
  });
  assert.equal(validBtn?.type, 'action-button');

  const doc = normalizeHi0UiDocument({
    id: 'doc-1',
    title: 'Doc',
    root: { type: 'text', content: 'Hello' },
  });
  assert.equal(doc?.version, 1);
  assert.equal(doc?.root.type, 'text');
});

test('incremental stateful compiler and compileStreamingHi0Ui match single-pass repairPartialHi0UiJson across every split', () => {
  const payload = JSON.stringify(
    {
      version: 1,
      id: 'equiv-stream-1',
      title: 'Escapes & Numbers "Quoted" \\u0041',
      subtitle: 'Line1\nLine2\tTabbed',
      badge: 'LIVE',
      initialState: { count: 42, ratio: -12.5e2, active: true, paused: false, note: 'ok' },
      root: {
        type: 'stack',
        gap: 'md',
        children: [
          {
            type: 'metric',
            label: 'Throughput',
            value: 1234.56,
            format: 'number',
            tone: 'success',
          },
          {
            type: 'text',
            content: 'Unicode \\u2713 and literal \\\\u1234 plus quotes "hi"',
          },
          {
            type: 'table',
            columns: [
              { key: 'svc', label: 'Service' },
              { key: 'ok', label: 'Healthy' },
            ],
            rows: [
              { svc: 'edge-1', ok: true },
              { svc: 'edge-2', ok: false },
            ],
          },
        ],
      },
    },
    null,
    2,
  );

  const session = createStreamingHi0UiCompiler();
  for (let i = 1; i <= payload.length; i += 1) {
    const prefix = payload.slice(0, i);
    const fromSession = session.compile(prefix, { fenceClosed: false });
    const fromGlobal = compileStreamingHi0Ui(prefix, { fenceClosed: false });

    const repaired = repairPartialHi0UiJson(prefix);
    const expectedDoc = repaired
      ? normalizeHi0UiDocument(JSON.parse(repaired), { allowEmptyStreamingShell: true })
      : null;

    assert.equal(fromSession.ok, Boolean(expectedDoc), `session.ok mismatch at split ${i}`);
    assert.equal(fromGlobal.ok, Boolean(expectedDoc), `global.ok mismatch at split ${i}`);
    assert.deepEqual(fromSession.document, expectedDoc, `session.document mismatch at split ${i}`);
    assert.deepEqual(fromGlobal.document, expectedDoc, `global.document mismatch at split ${i}`);
  }

  // Verify prefix divergence falls back cleanly to a fresh scan
  const diverged = JSON.stringify({
    version: 1,
    id: 'diverged-card',
    title: 'Fresh Payload',
    root: { type: 'text', content: 'Replaced mid-stream' },
  });
  const divergedRes = session.compile(diverged.slice(0, diverged.length - 4), {
    fenceClosed: false,
  });
  assert.equal(divergedRes.ok, true);
  assert.equal(divergedRes.document?.id, 'diverged-card');

  // Verify reset() clears state and allows compiling a new stream
  session.reset();
  const afterReset = session.compile(diverged, { fenceClosed: true });
  assert.equal(afterReset.ok, true);
  assert.equal(afterReset.streaming, false);
  assert.equal(afterReset.document?.id, 'diverged-card');
});

test('incremental scanner handles mid-escape, incomplete \\uXXXX, partial keywords/numbers, and trailing commas across chunk boundaries', () => {
  const cases: string[][] = [
    // Dangling backslash across chunks
    [
      '{"id":"esc1","title":"Hello\\',
      '{"id":"esc1","title":"Hello\\nWorld","root":{"type":"text","content":"ok"}}',
    ],
    // Incomplete \uXXXX with even vs odd backslashes across chunks
    [
      '{"id":"uni1","title":"Hi\\u12',
      '{"id":"uni1","title":"Hi\\u1234","root":{"type":"text","content":"ok"}}',
    ],
    [
      '{"id":"uni2","title":"Hi\\\\u12',
      '{"id":"uni2","title":"Hi\\\\u1234","root":{"type":"text","content":"ok"}}',
    ],
    // Partial keywords and numbers across chunks
    [
      '{"id":"prim1","initialState":{"a":tr',
      '{"id":"prim1","initialState":{"a":true,"b":fal',
      '{"id":"prim1","initialState":{"a":true,"b":false,"c":12.',
      '{"id":"prim1","initialState":{"a":true,"b":false,"c":12.5e+',
      '{"id":"prim1","initialState":{"a":true,"b":false,"c":12.5e+2},"root":{"type":"text","content":"done"}}',
    ],
    // Mid-key and trailing comma rollbacks across chunks
    [
      '{"id":"roll1","title":"T","root":{"type":"stack","children":[{"type":"text","content":"A"},',
      '{"id":"roll1","title":"T","root":{"type":"stack","children":[{"type":"text","content":"A"},{"typ',
      '{"id":"roll1","title":"T","root":{"type":"stack","children":[{"type":"text","content":"A"},{"type":"text","content":"B"}]}}',
    ],
  ];

  for (const chunks of cases) {
    const compiler = createStreamingHi0UiCompiler();
    for (const chunk of chunks) {
      const res = compiler.compile(chunk, { fenceClosed: false });
      const repaired = repairPartialHi0UiJson(chunk);
      const expected = repaired
        ? normalizeHi0UiDocument(JSON.parse(repaired), { allowEmptyStreamingShell: true })
        : null;
      assert.equal(res.ok, Boolean(expected));
      assert.deepEqual(res.document, expected);
    }
  }
});

test('compileStreamingHi0Ui strips fences at most once per call and triggers zero JSON.parse exceptions on unclosed nested braces', () => {
  const payload = JSON.stringify({
    version: 1,
    id: 'fast-wrapper-test',
    title: 'Nested Braces',
    root: {
      type: 'stack',
      children: [
        { type: 'metric', label: 'A', value: 1 },
        { type: 'metric', label: 'B', value: 2 },
        { type: 'text', content: 'Final item' },
      ],
    },
  });

  // Collect partial prefixes that specifically end with a nested `}` (not the root `}`)
  const nestedBracePrefixes: string[] = [];
  for (let i = 1; i < payload.length - 1; i += 1) {
    if (payload[i - 1] === '}') {
      nestedBracePrefixes.push(payload.slice(0, i));
    }
  }
  assert.ok(nestedBracePrefixes.length >= 2, 'Expected multiple nested `}` truncation points');

  const origTrimStart = String.prototype.trimStart;
  const origParse = JSON.parse;
  let trimStartCalls = 0;
  let parseThrows = 0;

  String.prototype.trimStart = function (...args: Parameters<typeof String.prototype.trimStart>) {
    trimStartCalls += 1;
    return origTrimStart.apply(this, args);
  };
  JSON.parse = function (...args: Parameters<typeof JSON.parse>) {
    try {
      return origParse.apply(JSON, args);
    } catch (err) {
      parseThrows += 1;
      throw err;
    }
  };

  try {
    // 1. Unfenced partial chunks ending in nested `}` -> at most 1 trimStart per call, 0 JSON.parse throws
    for (const prefix of nestedBracePrefixes) {
      trimStartCalls = 0;
      const res = compileStreamingHi0Ui(prefix, { fenceClosed: false });
      assert.equal(res.ok, true);
      assert.equal(res.streaming, true);
      assert.ok(
        trimStartCalls <= 1,
        `Expected stripFenceWrapper (trimStart) <= 1 per unfenced call, got ${trimStartCalls}`,
      );
    }
    assert.equal(parseThrows, 0, 'Unclosed chunks ending in nested `}` must trigger zero JSON.parse throws');

    // 2. Fenced partial chunk -> stripFenceWrapper runs once (no double call inside repair)
    const fenced = `\`\`\`hi0-ui\n${nestedBracePrefixes[0]}`;
    trimStartCalls = 0;
    const fencedRes = compileStreamingHi0Ui(fenced, { fenceClosed: false });
    assert.equal(fencedRes.ok, true);
    assert.equal(parseThrows, 0);
    // Opening fence strip calls trimStart once on raw and once on post-newline inner text (still 1 stripFenceWrapper call, vs 4 if called twice)
    assert.ok(
      trimStartCalls <= 2,
      `Expected single stripFenceWrapper execution (<=2 trimStart calls with opening fence), got ${trimStartCalls}`,
    );

    // 3. Omitted fenceClosed on partial chunk ending in nested `}` -> 0 JSON.parse throws
    const omittedFenceRes = compileStreamingHi0Ui(nestedBracePrefixes[1] ?? nestedBracePrefixes[0]!);
    assert.equal(omittedFenceRes.ok, true);
    assert.equal(omittedFenceRes.streaming, true);
    assert.equal(parseThrows, 0);

    // 4. Omitted fenceClosed on complete balanced root payload -> fast path succeeds with streaming: false
    const completeOmittedRes = compileStreamingHi0Ui(payload);
    assert.equal(completeOmittedRes.ok, true);
    assert.equal(completeOmittedRes.streaming, false);
    assert.equal(parseThrows, 0);
  } finally {
    String.prototype.trimStart = origTrimStart;
    JSON.parse = origParse;
  }
});

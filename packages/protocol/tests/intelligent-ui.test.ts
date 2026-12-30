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

  assert.equal(isValidHi0UiActionUrl('https://hi0.dev/docs'), true);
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
    url: 'https://hi0.dev/docs',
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

test('incremental AST compiler matches repairPartialHi0UiJson + JSON.parse + normalizeHi0UiDocument across representative cards and edge-case payloads', () => {
  const representativeCard = JSON.stringify(
    {
      version: 1,
      id: 'diff-card-full',
      title: 'Telemetry & Controls \uD83D\uDE00',
      subtitle: 'Tabs, tables, charts, checklists',
      badge: 'DIFF',
      initialState: { seats: 5, enabled: true, mode: 'pro', note: 'line1\nline2' },
      root: {
        type: 'stack',
        gap: 'md',
        children: [
          {
            type: 'grid',
            columns: 2,
            children: [
              { type: 'metric', label: 'Cost', expression: 'seats * 10', format: 'currency' },
              { type: 'metric', label: 'Delta', value: -0, format: 'number' },
            ],
          },
          {
            type: 'tabs',
            stateKey: 'view',
            defaultTab: 't1',
            tabs: [
              {
                id: 't1',
                label: 'Table',
                children: [
                  {
                    type: 'table',
                    filterable: true,
                    columns: [
                      { key: 'name', label: 'Name' },
                      { key: 'val', label: 'Value', numeric: true },
                    ],
                    rows: [
                      { name: 'alpha', val: 12.5 },
                      { name: 'beta', val: -3e2 },
                    ],
                  },
                ],
              },
              {
                id: 't2',
                label: 'Tasks',
                children: [
                  {
                    type: 'checklist',
                    stateKey: 'tasks',
                    label: 'Checklist',
                    items: [
                      { id: 'a', label: 'First', defaultChecked: true },
                      { id: 'b', label: 'Second', defaultChecked: false },
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: 'bar-chart',
            title: 'Load',
            items: [
              { label: 'A', value: 42 },
              { label: 'B', value: 78 },
            ],
          },
        ],
      },
    },
    null,
    2,
  );

  // Test every 7-char boundary across the representative card
  const session = createStreamingHi0UiCompiler();
  for (let i = 1; i <= representativeCard.length; i += 7) {
    const prefix = representativeCard.slice(0, i);
    const inc = session.compile(prefix, { fenceClosed: false });
    const repaired = repairPartialHi0UiJson(prefix);
    let expectedDoc = null;
    if (repaired) {
      try {
        expectedDoc = normalizeHi0UiDocument(JSON.parse(repaired), {
          allowEmptyStreamingShell: true,
        });
      } catch {
        expectedDoc = null;
      }
    }
    assert.equal(inc.ok, Boolean(expectedDoc), `ok mismatch at offset ${i}`);
    assert.deepEqual(inc.document, expectedDoc, `document mismatch at offset ${i}`);
  }

  // Edge-case payloads tested at EVERY single character boundary:
  // raw control characters, trailing commas, duplicate keys, __proto__ key, escapes, negative/exponent numbers
  const edgePayloads = [
    '{"id":"ctrl","title":"Raw\nNewline\tTab\rCR","root":{"type":"text","content":"A\x07B"}}',
    '{"id":"tc","title":"Trailing","root":{"type":"stack","children":[{"type":"text","content":"One",},{"type":"text","content":"Two"},],}}',
    '{"id":"dup","title":"First","title":"Second","__proto__":{"polluted":true},"root":{"type":"text","content":"Safe"}}',
    '{"id":"nums","initialState":{"a":-0,"b":12.34e-2,"c":true,"d":false,"e":null},"root":{"type":"text","content":"Esc \\" \\\\ \\/ \\b \\f \\n \\r \\t \\u0041"}}',
  ];

  for (const payload of edgePayloads) {
    const edgeCompiler = createStreamingHi0UiCompiler();
    for (let i = 1; i <= payload.length; i += 1) {
      const prefix = payload.slice(0, i);
      const inc = edgeCompiler.compile(prefix, { fenceClosed: false });
      const repaired = repairPartialHi0UiJson(prefix);
      let expectedDoc = null;
      if (repaired) {
        try {
          expectedDoc = normalizeHi0UiDocument(JSON.parse(repaired), {
            allowEmptyStreamingShell: true,
          });
        } catch {
          expectedDoc = null;
        }
      }
      assert.equal(inc.ok, Boolean(expectedDoc), `edge ok mismatch at offset ${i} for ${payload.slice(0, 20)}`);
      assert.deepEqual(inc.document, expectedDoc, `edge doc mismatch at offset ${i} for ${payload.slice(0, 20)}`);
    }
    // Verify Object.prototype was not polluted by __proto__ key
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  }
});

test('incremental AST compiler preserves exact object identity for closed sibling nodes and closed table rows across streaming chunks', () => {
  const fullPayload = JSON.stringify({
    version: 1,
    id: 'struct-share-1',
    title: 'Structural Sharing Card',
    root: {
      type: 'stack',
      gap: 'md',
      children: [
        { type: 'metric', label: 'CPU', value: 42, unit: '%' },
        {
          type: 'card',
          title: 'Completed Section',
          children: [
            { type: 'text', content: 'Stable text node' },
            { type: 'badge', label: 'OK', tone: 'success' },
          ],
        },
        {
          type: 'table',
          columns: [
            { key: 'host', label: 'Host' },
            { key: 'ms', label: 'Latency', numeric: true },
          ],
          rows: [
            { host: 'node-1', ms: 12 },
            { host: 'node-2', ms: 18 },
            { host: 'node-3', ms: 24 },
          ],
        },
        { type: 'text', content: 'Final streaming tail content that arrives last' },
      ],
    },
  });

  const compiler = createStreamingHi0UiCompiler();

  // Chunk 1: metric + card closed, table has 1 closed row + partial 2nd row
  const idxAfterRow1 = fullPayload.indexOf('node-2') + 4;
  const res1 = compiler.compile(fullPayload.slice(0, idxAfterRow1), { fenceClosed: false });
  assert.equal(res1.ok, true);
  assert.equal(res1.document?.root.type, 'stack');
  const root1 = res1.document!.root;
  assert.equal(root1.children.length, 3);
  const metricRef1 = root1.children[0];
  const cardRef1 = root1.children[1];
  const table1 = root1.children[2];
  assert.equal(table1?.type, 'table');
  const row0Ref1 = table1.rows[0];

  // Chunk 2: table has 2 closed rows + partial 3rd row
  const idxAfterRow2 = fullPayload.indexOf('node-3') + 4;
  const res2 = compiler.compile(fullPayload.slice(0, idxAfterRow2), { fenceClosed: false });
  assert.equal(res2.ok, true);
  assert.equal(res2.document?.root.type, 'stack');
  const root2 = res2.document!.root;
  assert.equal(root2.children[0], metricRef1, 'Closed metric sibling must keep exact object identity');
  assert.equal(root2.children[1], cardRef1, 'Closed card sibling must keep exact object identity');
  const table2 = root2.children[2];
  assert.equal(table2?.type, 'table');
  assert.equal(table2.rows[0], row0Ref1, 'Closed table row must keep exact object identity while table streams');
  assert.equal(table2.columns, table1.columns, 'Closed table columns array must keep exact object identity');

  // Chunk 3: table closed, final text node streaming
  const idxMidTail = fullPayload.indexOf('arrives last');
  const res3 = compiler.compile(fullPayload.slice(0, idxMidTail), { fenceClosed: false });
  assert.equal(res3.ok, true);
  assert.equal(res3.document?.root.type, 'stack');
  const root3 = res3.document!.root;
  assert.equal(root3.children[0], metricRef1);
  assert.equal(root3.children[1], cardRef1);
  const tableRef3 = root3.children[2];

  // Chunk 4: final closed fence
  const res4 = compiler.compile(fullPayload, { fenceClosed: true });
  assert.equal(res4.ok, true);
  assert.equal(res4.streaming, false);
  assert.equal(res4.document?.root.type, 'stack');
  const root4 = res4.document!.root;
  assert.equal(root4.children[0], metricRef1, 'Closed metric must keep identity on final fence close');
  assert.equal(root4.children[1], cardRef1, 'Closed card must keep identity on final fence close');
  assert.equal(root4.children[2], tableRef3, 'Closed table must keep identity on final fence close');
});


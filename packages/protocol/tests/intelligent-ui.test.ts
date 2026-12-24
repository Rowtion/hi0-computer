import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HI0_UI_ALLOWED_INTENTS,
  cleanStateKey,
  compileStreamingHi0Ui,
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

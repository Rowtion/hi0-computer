import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FxToolContext } from 'libfx/node';
import {
  compileStreamingHi0Ui,
  composeManagedAgentInstructions,
  createDesktopCustomizationTools,
  DesktopCustomizationStore,
  evaluateHi0UiExpression,
  isValidHi0UiActionUrl,
  normalizeHi0UiNode,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DUMMY_CTX = {
  sessionId: 'sess_iui_test',
  signal: new AbortController().signal,
} as unknown as FxToolContext;

test('compileStreamingHi0Ui progressively auto-closes EVERY single character prefix (1..N) without throwing', () => {
  const fullPayload = JSON.stringify(
    {
      id: 'cloud-cost-sim',
      title: 'Cluster Cost & Throughput Simulator',
      subtitle: 'Tune worker replicas and instance tier\\nwith live projections',
      badge: 'INTERACTIVE',
      badgeTone: 'info',
      slot: 'top-right',
      tone: 'dark',
      initialState: {
        replicas: 6,
        spotEnabled: true,
      },
      root: {
        type: 'stack',
        gap: 'md',
        children: [
          {
            type: 'grid',
            columns: 2,
            children: [
              {
                type: 'metric',
                label: 'Monthly Spend',
                expression: 'replicas * (spotEnabled ? 42.5 : 85)',
                format: 'currency',
                tone: 'info',
              },
              {
                type: 'metric',
                label: 'Peak RPS',
                expression: 'replicas * 320',
                unit: 'req/s',
                delta: '+18%',
                tone: 'success',
              },
            ],
          },
          {
            type: 'slider',
            stateKey: 'replicas',
            label: 'Worker Replicas',
            min: 1,
            max: 32,
            step: 1,
            defaultValue: 6,
          },
          {
            type: 'toggle',
            stateKey: 'spotEnabled',
            label: 'Spot Preemptible Pool',
            defaultValue: true,
          },
          {
            type: 'sparkline',
            label: 'Latency p95',
            values: [28, 26, 25, 22, 19, 18.4],
            unit: 'ms',
            tone: 'success',
          },
          {
            type: 'bar-chart',
            title: 'Regional Load',
            unit: '%',
            items: [
              { label: 'us-west', value: 72, tone: 'info' },
              { label: 'eu-central', expression: 'min(100, replicas * 8)', tone: 'success' },
            ],
          },
          {
            type: 'checklist',
            stateKey: 'rolloutSteps',
            label: 'Rollout Gate',
            items: [
              { id: 'canary', label: 'Verify canary health', defaultChecked: true },
              { id: 'autoscale', label: 'Enable HPA target', defaultChecked: false },
            ],
          },
          {
            type: 'action-button',
            label: 'Apply Plan in Chat',
            variant: 'primary',
            intent: 'send_prompt',
            prompt: 'Deploy cluster with {{replicas}} replicas',
            includeState: true,
          },
        ],
      },
    },
    null,
    2,
  );

  let firstDocSeenAt = -1;
  let maxTopChildrenSeen = 0;

  for (let i = 1; i < fullPayload.length; i += 1) {
    const prefix = fullPayload.slice(0, i);
    const res = compileStreamingHi0Ui(prefix, { fenceClosed: false });
    assert.equal(res.streaming, true, `Prefix length ${i} should be flagged streaming=true`);
    if (res.ok && res.document) {
      if (firstDocSeenAt === -1) firstDocSeenAt = i;
      if (res.document.root.type === 'stack') {
        assert.ok(
          res.document.root.children.length >= maxTopChildrenSeen,
          `Completed top-level child count must grow monotonically during streaming (at prefix ${i}: ${res.document.root.children.length} < ${maxTopChildrenSeen})`,
        );
        maxTopChildrenSeen = res.document.root.children.length;
      }
    }
  }

  assert.ok(firstDocSeenAt > 0 && firstDocSeenAt < 45, 'Title/id shell should stream in within first ~45 chars');
  assert.equal(maxTopChildrenSeen, 7, 'All 7 top-level child nodes must progressively stream in');

  const finalRes = compileStreamingHi0Ui(fullPayload, { fenceClosed: true });
  assert.equal(finalRes.ok, true);
  assert.equal(finalRes.streaming, false);
  assert.equal(finalRes.document?.id, 'cloud-cost-sim');
  assert.equal(finalRes.document?.root.type, 'stack');
  if (finalRes.document?.root.type === 'stack') {
    assert.equal(finalRes.document.root.children.length, 7);
  }
});

test('evaluateHi0UiExpression computes arithmetic/ternary/math safely and rejects prototype/property/code-injection attacks', () => {
  const specSrc = readFileSync(resolve(__dirname, '../src/intelligent-ui-spec.ts'), 'utf8');
  assert.doesNotMatch(specSrc, /\beval\s*\(|new\s+Function\b/);

  const state = {
    price: 49,
    seats: 12,
    annual: true,
    discountPct: '15',
    tasks: ['a', 'b', 'c'],
  };

  assert.equal(
    evaluateHi0UiExpression('price * seats * (annual ? (1 - discountPct / 100) : 1)', state),
    49 * 12 * 0.85,
  );
  assert.equal(evaluateHi0UiExpression('round(tasks / 5 * 100, 1)', state), 60);
  assert.equal(evaluateHi0UiExpression('clamp(seats * 10, 0, 100)', state), 100);
  assert.equal(evaluateHi0UiExpression('max(10, min(50, 2 ** 5))', state), 32);
  assert.equal(evaluateHi0UiExpression('100 / 0', state), 0);
  assert.equal(evaluateHi0UiExpression('missingVar + 7', state), 7);

  // Adversarial injection & prototype access attempts MUST all return null
  const maliciousPayloads = [
    '__proto__',
    'constructor',
    'prototype',
    'toString()',
    'valueOf()',
    'price.toString()',
    'tasks[0]',
    'globalThis',
    'window.location',
    'process.env',
    'Function("return 1")()',
    'eval(1)',
    'fetch("https://evil.example")',
    'price = 999',
    '1; 2',
    '"string"',
    '`template`',
    `${'('.repeat(30)}1${')'.repeat(30)}`,
  ];

  for (const bad of maliciousPayloads) {
    assert.equal(
      evaluateHi0UiExpression(bad, state),
      null,
      `Malicious or disallowed expression must be rejected: ${bad}`,
    );
  }
});

test('action-button strictly allowlists intents and enforces ^https?:// on open_url', () => {
  assert.equal(isValidHi0UiActionUrl('https://hi0.app/docs'), true);
  assert.equal(isValidHi0UiActionUrl('http://127.0.0.1:5173/demo'), true);
  assert.equal(isValidHi0UiActionUrl('javascript:alert(1)'), false);
  assert.equal(isValidHi0UiActionUrl('JAVASCRIPT:evil()'), false);
  assert.equal(isValidHi0UiActionUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isValidHi0UiActionUrl('file:///etc/passwd'), false);
  assert.equal(isValidHi0UiActionUrl('//evil.example.com/path'), false);

  assert.equal(
    normalizeHi0UiNode({
      type: 'action-button',
      label: 'XSS',
      intent: 'open_url',
      url: 'javascript:alert(1)',
    }),
    null,
  );
  assert.equal(
    normalizeHi0UiNode({
      type: 'action-button',
      label: 'Run Arbitrary Shell',
      intent: 'exec_shell',
    }),
    null,
  );
  const validBtn = normalizeHi0UiNode({
    type: 'action-button',
    label: 'Open Docs',
    intent: 'open_url',
    url: 'https://hi0.app/docs',
  });
  assert.equal(validBtn?.type, 'action-button');
});

test('DesktopCustomizationStore & desktop_customize validate, persist, and reload intelligent-ui widgets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-iui-desktop-'));
  try {
    const store = new DesktopCustomizationStore({ resolveRootDir: () => dir });
    const tools = createDesktopCustomizationTools(store);
    const deskTool = tools.find((t) => t.name === 'desktop_customize')!;

    // Reject intelligent-ui without a valid `ui` tree
    const badRes = await deskTool.execute(
      {
        action: 'upsert_widget',
        id: 'broken-ui',
        kind: 'intelligent-ui',
        slot: 'top-right',
      },
      DUMMY_CTX,
    );
    assert.equal(typeof badRes === 'object' && badRes.isError, true);

    // Upsert valid intelligent-ui widget
    const goodResRaw = await deskTool.execute(
      {
        action: 'upsert_widget',
        id: 'gpu-budget',
        kind: 'intelligent-ui',
        slot: 'top-right',
        tone: 'dark',
        ui: {
          id: 'gpu-budget',
          title: 'VRAM Budget',
          badge: 'LIVE',
          root: {
            type: 'stack',
            children: [
              { type: 'slider', stateKey: 'batch', label: 'Batch Size', min: 1, max: 64, defaultValue: 16 },
              { type: 'metric', label: 'Allocated VRAM', expression: 'batch * 0.75', unit: 'GB' },
            ],
          },
        },
      },
      DUMMY_CTX,
    );
    assert.equal(typeof goodResRaw, 'string');
    const parsed = JSON.parse(goodResRaw as string) as { ok: boolean; widgetCount: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.widgetCount, 1);

    // Reload from disk and verify persistence + slot update
    const reloaded = new DesktopCustomizationStore({ resolveRootDir: () => dir });
    assert.equal(reloaded.getState().widgets.length, 1);
    assert.equal(reloaded.getState().widgets[0].kind, 'intelligent-ui');
    assert.equal(reloaded.getState().widgets[0].ui?.title, 'VRAM Budget');

    reloaded.applyPatch({ upsertWidget: { id: 'gpu-budget', slot: 'bottom-left' } });
    assert.equal(reloaded.getState().widgets[0].slot, 'bottom-left');
    assert.equal(reloaded.getState().widgets[0].ui?.title, 'VRAM Budget');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('composeManagedAgentInstructions includes concise hi0-ui and hi0.desktop guidance', () => {
  const prompt = composeManagedAgentInstructions();
  assert.match(prompt, /```hi0-ui/);
  assert.match(prompt, /Pin to Desktop/);
  assert.match(prompt, /hi0\.desktop\.pin_ui/);
});

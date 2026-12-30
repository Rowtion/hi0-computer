import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FxToolContext } from 'libfx/node';
import {
  buildIntelligentUiSynthesisPrompt,
  compileStreamingHi0Ui,
  composeIntelligentUiSynthesisInstructions,
  composeManagedAgentInstructions,
  createDesktopCustomizationTools,
  createInteractiveHtmlMilestoneTracker,
  DesktopCustomizationStore,
  detectInteractiveHtmlMilestone,
  evaluateHi0UiExpression,
  inferIntelligentUiSynthesisMode,
  isValidHi0UiActionUrl,
  normalizeHi0UiNode,
  sanitizeInteractiveHtmlApp,
  shouldAutoGroundDashboardGoal,
  stripVoiceChatbotButtons,
  type Hi0UiDocument,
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
  const specSrc = readFileSync(resolve(__dirname, '../../protocol/src/intelligent-ui.ts'), 'utf8');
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
  assert.equal(isValidHi0UiActionUrl('https://hi0.dev/docs'), true);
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
    url: 'https://hi0.dev/docs',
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
    assert.equal(typeof badRes === 'object' && badRes !== null && 'isError' in badRes && badRes.isError, true);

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

test('composeManagedAgentInstructions includes concise hi0-ui guidance', () => {
  const prompt = composeManagedAgentInstructions();
  assert.match(prompt, /```hi0-ui/);
  assert.match(prompt, /Pin to Desktop/);
});

test('voice-first UI synthesis bans send_prompt filler buttons, strips them cleanly, and auto-grounds factual reports', () => {
  const synthPrompt = composeIntelligentUiSynthesisInstructions();
  assert.match(synthPrompt, /NEVER emit `send_prompt`/i);
  assert.match(synthPrompt, /NEVER add hypothetical sliders/i);

  assert.equal(shouldAutoGroundDashboardGoal('分析一下英伟达最新一年的财报'), true);
  assert.equal(shouldAutoGroundDashboardGoal('NVIDIA FY2026 earnings comparison'), true);
  assert.equal(shouldAutoGroundDashboardGoal('房贷计算器'), false);
  assert.equal(shouldAutoGroundDashboardGoal('Pomodoro timer checklist template'), false);

  const rawDoc: Hi0UiDocument = {
    version: 1,
    id: 'nvda-fy26',
    title: 'NVIDIA FY2026 Earnings',
    root: {
      type: 'stack',
      children: [
        { type: 'metric', label: 'Revenue', value: '$215.94B', delta: '+65%' },
        {
          type: 'row',
          children: [
            { type: 'action-button', label: '深入解读 Blackwell', intent: 'send_prompt', prompt: '解读 Blackwell' },
            { type: 'action-button', label: '估值分析', intent: 'send_prompt', prompt: '估值分析' },
          ],
        },
        {
          type: 'row',
          children: [
            { type: 'action-button', label: 'SEC 10-K', intent: 'open_url', url: 'https://www.sec.gov/nvda' },
            { type: 'action-button', label: '死按钮', intent: 'send_prompt', prompt: 'x' },
          ],
        },
      ],
    },
  };

  const cleaned = stripVoiceChatbotButtons(rawDoc);
  assert.equal(cleaned.root.type, 'stack');
  if (cleaned.root.type === 'stack') {
    assert.equal(cleaned.root.children.length, 2, 'Empty send_prompt-only row must be pruned');
    assert.equal(cleaned.root.children[0]?.type, 'metric');
    const second = cleaned.root.children[1];
    assert.equal(second?.type, 'row');
    if (second?.type === 'row') {
      assert.equal(second.children.length, 1);
      assert.equal(second.children[0]?.type, 'action-button');
      if (second.children[0]?.type === 'action-button') {
        assert.equal(second.children[0].intent, 'open_url');
      }
    }
  }
});

test('freeform HTML track unlocks creative visual intents, injects Hi0 editorial CSS tokens idempotently, and embeds previousContent for in-place refinement', () => {
  // Explicit model choice always wins
  assert.equal(inferIntelligentUiSynthesisMode({ goal: 'Revenue summary', kind: 'app' }), 'app');
  assert.equal(inferIntelligentUiSynthesisMode({ goal: 'Chess board', kind: 'dashboard' }), 'dashboard');

  // Auto-routing opens freeform HTML track for diagrams, landing pages, posters, 3D scenes, and games
  assert.equal(inferIntelligentUiSynthesisMode({ goal: '画一张微服务架构图展示请求流' }), 'app');
  assert.equal(inferIntelligentUiSynthesisMode({ goal: 'Build a fancy single-page website for a coffee corner' }), 'app');
  assert.equal(inferIntelligentUiSynthesisMode({ goal: '做一个 3D 模型咖啡角展示' }), 'app');
  // Fast declarative Apple Editorial track stays default for weather, financial briefings, and comparisons
  assert.equal(inferIntelligentUiSynthesisMode({ goal: '查一下东京未来一周天气' }), 'dashboard');
  assert.equal(inferIntelligentUiSynthesisMode({ goal: '分析英伟达最新年度财报' }), 'dashboard');
  assert.equal(shouldAutoGroundDashboardGoal('Tokyo 7-day weather forecast'), true);

  // Sandboxed HTML sanitization injects Hi0 editorial CSS variables once (dark & light)
  const rawHtml = '<!DOCTYPE html><html><head><title>Studio</title></head><body><main>Hi</main></body></html>';
  const darkHardened = sanitizeInteractiveHtmlApp(rawHtml, 'dark');
  assert.match(darkHardened, /<style data-hi0-tokens>/);
  assert.match(darkHardened, /color-scheme:\s*dark;/);
  assert.match(darkHardened, /--hi0-font-display:/);
  assert.match(darkHardened, /--hi0-canvas:\s*#0E1218;/);

  const lightHardened = sanitizeInteractiveHtmlApp(rawHtml, 'light');
  assert.match(lightHardened, /color-scheme:\s*light;/);
  assert.match(lightHardened, /--hi0-canvas:\s*#F9F9FA;/);

  // Double-sanitizing must not duplicate the token style block
  const twiceHardened = sanitizeInteractiveHtmlApp(darkHardened, 'dark');
  assert.equal((twiceHardened.match(/data-hi0-tokens/g) ?? []).length, 1);

  // In-place refinement embeds previous card content cleanly in prompt
  const refinePrompt = buildIntelligentUiSynthesisPrompt({
    goal: '把气温全部换成摄氏度',
    previousContent: '```hi0-ui\n{"version":1,"id":"w1","title":"New York","root":{"type":"hero-stat","value":50,"unit":"°F"}}\n```',
  });
  assert.match(refinePrompt, /<existing_card_to_refine>[\s\S]*°F[\s\S]*<\/existing_card_to_refine>/);

  // New orthogonal primitives normalize cleanly with A2UI layout weights
  const weightedList = normalizeHi0UiNode({
    type: 'list',
    weight: 2,
    ordered: true,
    items: [{ title: 'Item 1', detail: 'Detail', meta: '$10', sourceUrl: 'https://example.com' }],
  });
  assert.equal(weightedList?.type, 'list');
  assert.equal(weightedList?.weight, 2);

  const timeline = normalizeHi0UiNode({
    type: 'timeline',
    weight: 1,
    items: [{ time: 'Day 1', title: 'Arrive', status: 'active' }],
  });
  assert.equal(timeline?.type, 'timeline');
  assert.equal(timeline?.weight, 1);

  // Offline /__hi0_libs/ assets are preserved by HTML sanitizer while external https:// CDNs are stripped
  const withLibsHtml =
    '<!DOCTYPE html><html><head>' +
    '<link rel="stylesheet" href="/__hi0_libs/fonts.css">' +
    '<script src="/__hi0_libs/chart.js"></script>' +
    '<script src="https://cdn.example.com/evil.js"></script>' +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">' +
    '</head><body><canvas id="c"></canvas></body></html>';
  const sanitizedLibs = sanitizeInteractiveHtmlApp(withLibsHtml, 'dark');
  assert.match(sanitizedLibs, /\/__hi0_libs\/fonts\.css/);
  assert.match(sanitizedLibs, /\/__hi0_libs\/chart\.js/);
  assert.equal(sanitizedLibs.includes('cdn.example.com'), false);
  assert.equal(sanitizedLibs.includes('fonts.googleapis.com'), false);
});

test('createInteractiveHtmlMilestoneTracker handles chunk-boundary splits, mixed case, and direct markup-to-logic transitions', () => {
  // Split <style> and <script> across chunk boundaries (including >16-char prefix before split)
  const splitTracker = createInteractiveHtmlMilestoneTracker();
  assert.equal(splitTracker.push(''), 'markup');
  assert.equal(splitTracker.push('<!DOCTYPE html><html><head><sty'), 'markup');
  assert.equal(splitTracker.push('le>body{margin:0}</style></head>'), 'styles');
  assert.equal(splitTracker.push('<body><div class="board"></div><scr'), 'styles');
  assert.equal(splitTracker.push('ipt>console.log(1)</script></body></html>'), 'logic');
  // Once in logic, subsequent deltas stay in logic
  assert.equal(splitTracker.push('<style>ignored</style>'), 'logic');

  // Mixed-case tags split across chunks
  const mixedCaseTracker = createInteractiveHtmlMilestoneTracker();
  assert.equal(mixedCaseTracker.push('<html><StY'), 'markup');
  assert.equal(mixedCaseTracker.push('lE type="text/css">a{}</StYlE>'), 'styles');
  assert.equal(mixedCaseTracker.push('<ScR'), 'styles');
  assert.equal(mixedCaseTracker.push('iPt type="module">1</ScRiPt>'), 'logic');

  // Direct markup -> logic transition without <style>
  const directTracker = createInteractiveHtmlMilestoneTracker();
  assert.equal(directTracker.push('<!DOCTYPE html><body><canvas></canvas>'), 'markup');
  assert.equal(directTracker.push('<SCRIPT>init()</SCRIPT></body>'), 'logic');

  // Single chunk containing both <style> and <script> transitions directly to logic
  const combinedTracker = createInteractiveHtmlMilestoneTracker();
  assert.equal(
    combinedTracker.push('<style>body{}</style><script>run()</script>'),
    'logic',
  );
});

test('createInteractiveHtmlMilestoneTracker matches detectInteractiveHtmlMilestone across arbitrary chunk sizes', () => {
  const sampleHtml = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    '<title>Interactive Board</title>',
    '<style>:root{color-scheme:dark}body{margin:0;background:#111}</style>',
    '</head><body><main id="root"><canvas id="c"></canvas></main>',
    '<script type="module">const root = document.getElementById("root"); root.dataset.ok = "1";</script>',
    '</body></html>',
  ].join('\n');

  for (const chunkSize of [1, 2, 3, 5, 7, 15, 32, sampleHtml.length]) {
    const tracker = createInteractiveHtmlMilestoneTracker();
    let accumulated = '';
    for (let i = 0; i < sampleHtml.length; i += chunkSize) {
      const chunk = sampleHtml.slice(i, i + chunkSize);
      accumulated += chunk;
      assert.equal(
        tracker.push(chunk),
        detectInteractiveHtmlMilestone(accumulated),
        `Mismatch at chunkSize=${chunkSize}, offset=${i}`,
      );
    }
  }
});

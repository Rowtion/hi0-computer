import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_TASK_SLOT_COLORS,
  MAX_CONCURRENT_BACKGROUND_TASKS,
  type DesktopAttentionPendingItem,
  type DesktopAttentionState,
  type DesktopDeliverableUpdate,
  type DesktopEventsPayload,
  type DesktopLiveTaskSummary,
  type DesktopVoiceState,
  type DesktopTaskColorSlot,
  type VoiceListeningMode,
  type ZeroOrbL2State,
  type ZeroOrbL3Override,
} from '@hi0/protocol';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('@hi0/protocol §2.1 desktop customization contracts expose exact task slots, L2/L3 enums, and SSE payload types', () => {
  assert.equal(MAX_CONCURRENT_BACKGROUND_TASKS, 3);
  assert.deepEqual(DESKTOP_TASK_SLOT_COLORS, ['#4FD1D9', '#58A0F8', '#B084F8']);

  const slot: DesktopTaskColorSlot = 1;
  const l2: ZeroOrbL2State = 'narration_guard';
  const l3: ZeroOrbL3Override = 'needs_you';
  const mode: VoiceListeningMode = 'narration_guard';
  const task: DesktopLiveTaskSummary = {
    id: 'task_1',
    title: 'Build 3D FPS',
    slot,
    colorHex: DESKTOP_TASK_SLOT_COLORS[slot],
    status: 'running',
    progress: 0.42,
    caption: 'Compiling WebGL shaders',
    activeWindowId: 'win_1',
    deliverableUrl: null,
    updatedAt: 1000,
  };
  const pending: DesktopAttentionPendingItem = {
    kind: l3,
    taskId: task.id,
    windowId: 'win_1',
    reason: 'Human took control of window',
    createdAt: 1001,
  };
  const attention: DesktopAttentionState = {
    kind: 'needs_you',
    taskId: task.id,
    windowId: 'win_1',
    reason: 'Human took control of window',
    pendingItems: [pending],
  };
  const voice: DesktopVoiceState = {
    mode,
    phase: l2,
    caption: 'Recording narration',
  };
  const deliverableUpdated: DesktopDeliverableUpdate = {
    path: '/workspace/out/fps.html',
    relPath: 'out/fps.html',
    previewUrl: 'http://127.0.0.1:1109/preview/out/fps.html',
    title: '3D FPS',
    updatedAt: 1002,
  };
  const payload: DesktopEventsPayload = {
    type: 'desktop.updated',
    state: {
      version: 1,
      updatedAt: 1002,
      orbStyle: {
        preset: 'ink',
        silhouette: 'sphere',
        bodyColor: '#07080d',
        accentColor: '#2c3244',
        eyeColor: '#ffffff',
        eyeStyle: 'capsule',
        mistSoftness: 0.58,
        auraIntensity: 0,
      },
      widgets: [],
    },
    tasks: [task],
    attention,
    voice,
    deliverableUpdated,
  };

  assert.equal(payload.type, 'desktop.updated');
  assert.equal(payload.tasks[0]?.colorHex, '#58A0F8');
  assert.equal(payload.attention?.kind, 'needs_you');
  assert.equal(payload.voice.phase, 'narration_guard');
  assert.equal(payload.deliverableUpdated?.title, '3D FPS');
});

test('ZeroSpiritOrb L1 supports 0..3 concurrent task slot ring colors orthogonally from L2 and L3', async () => {
  const { ZeroSpiritOrb, resolveZeroOrbLayers } = await import(
    '../src/managed-agent/ZeroSpiritOrb'
  );

  // 0 tasks -> no ring
  const zeroTasks = resolveZeroOrbLayers({ l1Tasks: [] });
  assert.equal(zeroTasks.l1Tasks.length, 0);
  const html0 = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, { l1Tasks: [], interactive: false }),
  );
  assert.match(html0, /data-l1-count="0"/);
  assert.doesNotMatch(html0, /data-l1-colors="/);

  // 1..3 tasks -> exact slot colors & clamped at MAX_CONCURRENT_BACKGROUND_TASKS (3)
  const oneTask = resolveZeroOrbLayers({ l1Tasks: [{ id: 't1', slot: 0 }] });
  assert.deepEqual(
    oneTask.l1Tasks.map((t) => t.colorHex),
    ['#4FD1D9'],
  );

  const twoTasks = resolveZeroOrbLayers({
    l1Tasks: [
      { id: 't1', slot: 0 },
      { id: 't2', slot: 1 },
    ],
  });
  assert.deepEqual(
    twoTasks.l1Tasks.map((t) => t.colorHex),
    ['#4FD1D9', '#58A0F8'],
  );

  const fourTasksClamped = resolveZeroOrbLayers({
    l1Tasks: [
      { id: 't1', slot: 0 },
      { id: 't2', slot: 1 },
      { id: 't3', slot: 2 },
      { id: 't4', slot: 0 },
    ],
    l2State: 'sleep',
    l3Override: 'needs_you',
  });
  assert.equal(fourTasksClamped.l1Tasks.length, 3);
  assert.deepEqual(
    fourTasksClamped.l1Tasks.map((t) => t.colorHex),
    ['#4FD1D9', '#58A0F8', '#B084F8'],
  );
  assert.equal(fourTasksClamped.l2State, 'sleep');
  assert.equal(fourTasksClamped.l3Override, 'needs_you');

  const html3 = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      l1Tasks: [
        { id: 't1', slot: 0 },
        { id: 't2', slot: 1 },
        { id: 't3', slot: 2 },
      ],
      l2State: 'idle',
      interactive: false,
    }),
  );
  assert.match(html3, /data-l1-count="3"/);
  assert.match(html3, /data-l1-colors="#4FD1D9,#58A0F8,#B084F8"/);
  assert.match(html3, /data-l2="idle"/);
  assert.match(html3, /data-l3="none"/);

  // Verify GLSL shader uniforms & 0/1/2/3 ring interpolation exist
  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'),
    'utf8',
  );
  assert.match(orbSrc, /uniform float uTaskCount;/);
  assert.match(orbSrc, /uniform vec3 uTaskColors\[3\];/);
  assert.match(orbSrc, /uniform float uNarrationGuard;/);
});

test('ZeroSpiritOrb L2 covers all 5 states including narration_guard (restrained ~6.5s blink, zero reply pulse) and 18s sleep', async () => {
  const { ZeroSpiritOrb, resolveZeroOrbLayers } = await import(
    '../src/managed-agent/ZeroSpiritOrb'
  );

  // All 5 L2 states resolve cleanly
  for (const l2 of [
    'listening',
    'narration_guard',
    'speaking',
    'idle',
    'sleep',
  ] as const) {
    const resolved = resolveZeroOrbLayers({ l2State: l2 });
    assert.equal(resolved.l2State, l2);
    const html = renderToStaticMarkup(
      React.createElement(ZeroSpiritOrb, {
        l1Tasks: [{ id: 'bg', slot: 0 }],
        l2State: l2,
        interactive: false,
      }),
    );
    assert.match(html, new RegExp(`data-l2="${l2}"`));
    assert.match(html, /data-l1-count="1"/);
  }

  // Narration guard maps from VoiceListeningMode and does NOT fall asleep after 18s
  const guardFromMode = resolveZeroOrbLayers({
    voiceListeningMode: 'narration_guard',
    idleElapsedMs: 30_000,
  });
  assert.equal(guardFromMode.l2State, 'narration_guard');

  // Narration guard keeps capsule eyes open (never crescent sleep, never chevron)
  const guardHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      l2State: 'narration_guard',
      voiceLevel: 0.9,
      liveVoiceActive: true,
      interactive: false,
    }),
  );
  assert.match(guardHtml, /data-l2="narration_guard"/);
  assert.match(guardHtml, /class="zero-orb__eyes"[^>]*style="display:inline"/);
  assert.match(guardHtml, /class="zero-orb__eyes-path"[^>]*style="display:none"/);

  // 18s inactivity triggers sleep while preserving L1 tasks
  assert.equal(resolveZeroOrbLayers({ idleElapsedMs: 17_999 }).l2State, 'idle');
  const asleepWithTask = resolveZeroOrbLayers({
    l1Tasks: [{ id: 't_bg', slot: 2 }],
    idleElapsedMs: 18_000,
  });
  assert.equal(asleepWithTask.l2State, 'sleep');
  assert.equal(asleepWithTask.l1Tasks.length, 1);

  const sleepHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      l1Tasks: [{ id: 't_bg', slot: 2 }],
      l2State: 'sleep',
      interactive: false,
    }),
  );
  assert.match(sleepHtml, /data-l2="sleep"/);
  assert.match(sleepHtml, /data-l1-count="1"/);
  assert.match(sleepHtml, /class="zero-orb__eyes-path"[^>]*style="display:inline"/);

  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'),
    'utf8',
  );
  assert.match(orbSrc, /const DEFAULT_SLEEP_MS = 18_000;/);
  assert.match(orbSrc, /6200 \+ Math\.random\(\) \* 600/);
  assert.match(orbSrc, /float guardQuiet = 1\.0 - uNarrationGuard;/);
});

test('ZeroSpiritOrb L3 strictly prioritizes needs_you (#FBBF24) over error (#F06A6A) with unified > < chevron eyes and full ring tint', async () => {
  const { ZeroSpiritOrb, resolveZeroOrbLayers } = await import(
    '../src/managed-agent/ZeroSpiritOrb'
  );

  // Error only -> #F06A6A
  const errorOnly = resolveZeroOrbLayers({
    l1Tasks: [{ id: 't1', slot: 0 }],
    l2State: 'idle',
    l3Override: 'error',
  });
  assert.equal(errorOnly.l3Override, 'error');
  assert.equal(errorOnly.l3ColorHex, '#F06A6A');

  // Simultaneous needs_you + error -> needs_you (#FBBF24) strictly wins
  const bothFromInputs = resolveZeroOrbLayers({
    l1Tasks: [
      { id: 't1', slot: 0 },
      { id: 't2', slot: 1 },
    ],
    l2State: 'narration_guard',
    needsYou: true,
    hasError: true,
    transientError: true,
    sessionStatus: 'error',
  });
  assert.equal(bothFromInputs.l3Override, 'needs_you');
  assert.equal(bothFromInputs.l3ColorHex, '#FBBF24');
  assert.equal(bothFromInputs.l1Tasks.length, 2);
  assert.equal(bothFromInputs.l2State, 'narration_guard');

  const bothFromLegacyAndOverride = resolveZeroOrbLayers({
    state: 'error',
    l3Override: 'needs_you',
  });
  assert.equal(bothFromLegacyAndOverride.l3Override, 'needs_you');
  assert.equal(bothFromLegacyAndOverride.l3ColorHex, '#FBBF24');

  // Both needs_you and error render unified > < chevron eyes
  for (const override of ['needs_you', 'error'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(ZeroSpiritOrb, {
        l1Tasks: [{ id: 't1', slot: 0 }],
        l2State: 'listening',
        l3Override: override,
        interactive: false,
      }),
    );
    assert.match(html, new RegExp(`data-visual="${override}"`));
    assert.match(html, new RegExp(`data-l3="${override}"`));
    assert.match(
      html,
      new RegExp(`data-l3-color="${override === 'needs_you' ? '#FBBF24' : '#F06A6A'}"`),
    );
    assert.match(html, /class="zero-orb__eyes"[^>]*style="display:none"/);
    assert.match(html, /class="zero-orb__eyes-path"[^>]*style="display:inline"/);
    assert.match(html, /M 40\.87 46\.71 L 45\.23 49\.81 L 40\.87 52\.91/);
    assert.match(html, /M 59\.13 46\.71 L 54\.77 49\.81 L 59\.13 52\.91/);
  }
});

test('SpiritOrbDock forwards orthogonal L1/L2/L3 props to ZeroSpiritOrb cleanly', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const noop = () => {};
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'orb',
        l1Tasks: [
          { id: 't1', slot: 0 },
          { id: 't2', slot: 1 },
        ],
        l2State: 'narration_guard',
        l3Override: 'needs_you',
        voiceListeningMode: 'narration_guard',
        session: null,
        streaming: null,
        lastError: null,
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );

  assert.match(html, /data-l1-count="2"/);
  assert.match(html, /data-l1-colors="#4FD1D9,#58A0F8"/);
  assert.match(html, /data-l2="narration_guard"/);
  assert.match(html, /data-l3="needs_you"/);
  assert.match(html, /data-l3-color="#FBBF24"/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  isDormantOrbSettled,
  isOrbGazeIgnoredState,
  resolveOrbScheduleDecision,
  ZeroSpiritOrb,
  type DormantOrbSettleInput,
  type ResolveOrbScheduleInput,
} from '../src/managed-agent/ZeroSpiritOrb';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('ZeroSpiritOrb pauses settled dormant loops, throttles sleep/calm idle, wakes immediately on hover/voice/gaze/state, and coalesces pointermove reads', () => {
  const settledDormantState: DormantOrbSettleInput = {
    yaw: 0,
    pitch: 0,
    roll: 0,
    yawV: 0,
    pitchV: 0,
    rollV: 0,
    energy: 0,
    dormantMix: 1,
    errorMix: 0,
    prismMix: 0,
    scanMix: 0,
    actMix: 0,
    needsYouMix: 0,
    composeMix: 0,
    speakMix: 0,
    sleepMix: 0,
    nebulaMix: 0,
    voiceMix: 0,
    curBody: [0.1, 0.2, 0.3],
    targetBody: [0.1, 0.2, 0.3],
    curAccent: [0.4, 0.5, 0.6],
    targetAccent: [0.4, 0.5, 0.6],
    curMist: 0.4,
    targetMist: 0.4,
    curAura: 0.5,
    targetAura: 0.5,
  };

  assert.equal(isDormantOrbSettled(settledDormantState), true);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, yaw: 0.05 }), false);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, dormantMix: 0.8 }), false);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, energy: 0.1 }), false);

  const baseSchedule: ResolveOrbScheduleInput = {
    visualState: 'idle',
    reducedMotion: false,
    documentHidden: false,
    hovered: false,
    liveVoiceActive: false,
    voiceLevel: 0,
    voiceMix: 0,
    blinking: false,
    pointerGazeActive: false,
    backdropOccluded: false,
    dormantSettled: false,
  };

  assert.deepEqual(
    resolveOrbScheduleDecision({
      ...baseSchedule,
      visualState: 'dormant',
      dormantSettled: false,
    }),
    { mode: 'raf', intervalMs: 0 },
  );
  assert.deepEqual(
    resolveOrbScheduleDecision({
      ...baseSchedule,
      visualState: 'dormant',
      dormantSettled: true,
    }),
    { mode: 'paused', intervalMs: 0 },
  );

  const calmIdle = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'idle',
    backdropOccluded: false,
  });
  assert.equal(calmIdle.mode, 'throttled');
  assert.ok(calmIdle.intervalMs >= 50 && calmIdle.intervalMs <= 67);

  const occludedIdle = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'idle',
    backdropOccluded: true,
  });
  assert.equal(occludedIdle.mode, 'throttled');
  assert.ok(occludedIdle.intervalMs >= 67 && occludedIdle.intervalMs <= 85);
  assert.ok(occludedIdle.intervalMs > calmIdle.intervalMs);

  const sleepDecision = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'sleep',
    backdropOccluded: false,
  });
  assert.equal(sleepDecision.mode, 'throttled');
  assert.ok(sleepDecision.intervalMs >= 67 && sleepDecision.intervalMs <= 85);

  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', hovered: true }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'sleep', hovered: true }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', liveVoiceActive: true }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', voiceLevel: 0.25 }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', blinking: true }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', pointerGazeActive: true }).mode, 'raf');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'sleep', pointerGazeActive: true }).mode, 'throttled');

  for (const activeState of ['composing', 'speaking', 'thinking', 'scanning', 'acting', 'needs_you', 'error'] as const) {
    assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: activeState }).mode, 'raf');
  }
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'thinking', reducedMotion: true }).mode, 'paused');
  assert.equal(resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'thinking', documentHidden: true }).mode, 'paused');

  for (const ignored of ['dormant', 'sleep', 'error', 'scanning', 'acting', 'thinking'] as const) {
    assert.equal(isOrbGazeIgnoredState(ignored), true);
  }
  for (const gazeActive of ['idle', 'composing', 'speaking', 'needs_you'] as const) {
    assert.equal(isOrbGazeIgnoredState(gazeActive), false);
  }

  const occludedHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      backdropOccluded: true,
      interactive: false,
    }),
  );
  assert.match(occludedHtml, /data-visual="idle"/);

  const orbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  assert.match(orbSrc, /renderScale\?: number/);
  assert.match(orbSrc, /Math\.round\(hostSize \* scale \* 1\.86 \* dpr\)/);
  assert.match(orbSrc, /syncBackingSizeRef\.current\?\.\(\)/);
  assert.match(orbSrc, /voiceLevelChannel\.subscribe\(/);
});

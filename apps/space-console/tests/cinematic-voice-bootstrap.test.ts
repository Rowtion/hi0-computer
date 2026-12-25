import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BOOTSTRAP_TRY_MISSIONS,
  DAWN_POST_FIRST_TURN_SILENCE_MS,
  DAWN_REVEAL_DURATION_MS,
  canStartDirectWake,
  evaluateAbyssBootstrapPoll,
  isAct0EngineCheckPending,
  resolveBootstrapEscapeAction,
  shouldTriggerDawnReveal,
  stripOnboardingQueryParam,
} from '../src/onboarding/voice-bootstrap-state';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../src');

test('shouldTriggerDawnReveal strictly gates Act 1 -> Act 2 on runtimeReady AND firstTurnCompleted', () => {
  // Never unveil during opening greeting even if runtime is ready and user spoke
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: false,
      userInteractionCount: 1,
      identitySaved: true,
      dawnApplied: true,
      silenceAfterFirstTurnElapsed: true,
    }),
    false,
  );

  // Never unveil while runtime is not ready even after first turn & user interaction
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: false,
      firstTurnCompleted: true,
      userInteractionCount: 2,
      identitySaved: true,
      dawnApplied: true,
      silenceAfterFirstTurnElapsed: true,
    }),
    false,
  );

  // Never unveil immediately after first turn if user has neither interacted nor paused 5s
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 0,
      identitySaved: false,
      dawnApplied: false,
      silenceAfterFirstTurnElapsed: false,
    }),
    false,
  );

  // Unveil once runtimeReady + firstTurnCompleted + user interaction
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 1,
      identitySaved: false,
      dawnApplied: false,
      silenceAfterFirstTurnElapsed: false,
    }),
    true,
  );

  // Unveil once runtimeReady + firstTurnCompleted + identity_saved tool
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 0,
      identitySaved: true,
      dawnApplied: false,
      silenceAfterFirstTurnElapsed: false,
    }),
    true,
  );

  // Unveil once runtimeReady + firstTurnCompleted + dawn_applied tool
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 0,
      identitySaved: false,
      dawnApplied: true,
      silenceAfterFirstTurnElapsed: false,
    }),
    true,
  );

  // Unveil once runtimeReady + firstTurnCompleted + 5s post-turn silence
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 0,
      identitySaved: false,
      dawnApplied: false,
      silenceAfterFirstTurnElapsed: true,
    }),
    true,
  );

  // Never re-trigger outside abyss phase
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'revealing',
      runtimeReady: true,
      firstTurnCompleted: true,
      userInteractionCount: 1,
      identitySaved: true,
      dawnApplied: true,
      silenceAfterFirstTurnElapsed: true,
    }),
    false,
  );

  assert.equal(DAWN_REVEAL_DURATION_MS, 900);
  assert.equal(DAWN_POST_FIRST_TURN_SILENCE_MS, 5_000);
  assert.equal(BOOTSTRAP_TRY_MISSIONS.length, 3);
});

test('stripOnboardingQueryParam cleanly strips ?onboarding=1 while preserving other query params and hash', () => {
  assert.equal(stripOnboardingQueryParam('http://127.0.0.1:17700/?onboarding=1'), '/');
  assert.equal(
    stripOnboardingQueryParam('http://127.0.0.1:17700/?foo=bar&onboarding=1&baz=2#desk'),
    '/?foo=bar&baz=2#desk',
  );
  assert.equal(stripOnboardingQueryParam('http://127.0.0.1:17700/?foo=bar'), null);
  assert.equal(stripOnboardingQueryParam('http://127.0.0.1:17700/'), null);
});

test('Single-Orb / Single-Voice-Hook architecture invariants hold across App, SpiritOrbDock, Hi0Onboarding, and CSS', () => {
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const orbSrc = readFileSync(resolve(SRC, 'managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');
  const stageCss = readFileSync(resolve(SRC, 'managed-agent/managed-stage.css'), 'utf8');

  // Zero duplicate SpiritOrbDock or ZeroSpiritOrb or useLiveDuplexVoice mounts
  assert.equal((appSrc.match(/<SpiritOrbDock\b/g) ?? []).length, 1);
  assert.equal((appSrc.match(/<ZeroSpiritOrb\b/g) ?? []).length, 0);
  assert.equal((appSrc.match(/CinematicVoiceBootstrap/g) ?? []).length, 0);
  assert.equal((dockSrc.match(/<ZeroSpiritOrb\b/g) ?? []).length, 1);
  assert.equal((dockSrc.match(/useLiveDuplexVoice\(/g) ?? []).length, 1);

  // Fix 1: Retina renderScale support on ZeroSpiritOrb (2.5x in abyss/revealing, capped at 640px)
  assert.ok(orbSrc.includes('renderScale?: number'));
  assert.ok(orbSrc.includes('Math.round(hostSize * scale * 1.86 * dpr)'));
  assert.ok(orbSrc.includes('syncBackingSizeRef.current?.()'));
  assert.ok(dockSrc.includes('renderScale={isAbyssOrRevealing ? 2.5 : 1}'));

  // Pure #05070B abyss veil with opacity transition and ZERO backdrop-filter
  assert.ok(appSrc.includes('className="hi0-abyss-veil"'));
  assert.ok(appSrc.includes('#05070B'));
  const abyssRuleIdx = stageCss.indexOf('.hi0-abyss-veil');
  assert.ok(abyssRuleIdx >= 0);
  const abyssSection = stageCss.slice(abyssRuleIdx, abyssRuleIdx + 900);
  assert.ok(abyssSection.includes('var(--hi0-abyss-bg'));
  assert.ok(abyssSection.includes('pointer-events: none'));
  assert.equal(abyssSection.includes('backdrop-filter'), false);
  assert.ok(stageCss.includes('translate3d(0, calc(-44vh + 50%), 0) scale(2.5)'));

  // Hi0Onboarding Act 0 never redirects to gemini-models pricing table, and exempts error/needsReboot states
  assert.equal(onboardingSrc.includes("setSetupStep('gemini-models')"), false);
  assert.ok(onboardingSrc.includes('handleVerifyGeminiKeyAndWake'));
  assert.ok(onboardingSrc.includes('data-action="wake-with-voice"'));
  assert.ok(onboardingSrc.includes('data-action="wake-silent"'));
  const act0GateIdx = onboardingSrc.indexOf('const showAct0KeyGate');
  assert.ok(act0GateIdx >= 0);
  const act0GateSlice = onboardingSrc.slice(act0GateIdx, act0GateIdx + 240);
  assert.ok(act0GateSlice.includes('!isError'));
  assert.ok(act0GateSlice.includes('!bootstrap?.needsReboot'));

  // Fix 2: Deterministic single-command mission launch (no dual text.input + mission_running race)
  assert.ok(appSrc.includes('launchBootstrapMission(prompt, label)'));
  assert.equal(appSrc.includes("sendBootstrapStageCue('mission_running'"), false);
  assert.ok(dockSrc.includes('launchBootstrapMission:'));
  assert.ok(voiceSrc.includes("type: 'bootstrap.launch_mission'"));

  // Fix 3: Stage occlusion (including Hi0BrowserWindow & spatial deliverables) suppresses text reply & completed sidecar
  assert.ok(dockSrc.includes('const effectiveBackdropOccluded = backdropOccluded || spatialDeliverables.length > 0;'));
  assert.ok(dockSrc.includes('deliverableOpenedTurnKeyRef'));
  const ephemeralIdx = dockSrc.indexOf('const ephemeralReply = useMemo(');
  assert.ok(ephemeralIdx >= 0);
  assert.ok(dockSrc.slice(ephemeralIdx, ephemeralIdx + 360).includes('effectiveBackdropOccluded'));
  const sidecarIdx = dockSrc.indexOf('const showOverheadSidecarCard =');
  assert.ok(sidecarIdx >= 0);
  assert.ok(
    dockSrc
      .slice(sidecarIdx, sidecarIdx + 240)
      .includes("!(effectiveBackdropOccluded && latestSidecar?.status === 'completed')"),
  );

  // Fix 4: Mic denial during bootstrap degrades smoothly to output-only WS playback + subtitles
  assert.ok(voiceSrc.includes("sendClientAudioDiag('mic_denied_bootstrap_fallback')"));
  assert.ok(voiceSrc.includes("activateWebSocketFallback('bootstrap_mic_denied', useWebRtcPrimary)"));
  assert.ok(voiceSrc.includes('(!stream && !bootstrapActiveRef.current)'));

  // Fix 5: Bootstrap completion clears bootstrapActiveRef & notifies WS so reconnects never replay greeting
  assert.ok(appSrc.includes('spiritOrbDockRef.current?.completeBootstrap()'));
  assert.ok(dockSrc.includes('liveVoice.completeBootstrap()'));
  assert.ok(voiceSrc.includes("type: 'bootstrap.complete'"));
  assert.ok(voiceSrc.includes('const stillInBootstrap = bootstrapActiveRef.current;'));

  // Completion strips ?onboarding=1 via stripOnboardingQueryParam & history.replaceState
  assert.ok(appSrc.includes('stripOnboardingQueryParam'));
  assert.ok(appSrc.includes('history.replaceState'));
});

test('isAct0EngineCheckPending and canStartDirectWake gate Act 0 wake on verified engine readiness', () => {
  // Pending during null, idle, or checking on non-ready first-boot runtime
  assert.equal(
    isAct0EngineCheckPending({ reconfigureMode: false, isReady: false, bootstrap: null }),
    true,
  );
  assert.equal(
    isAct0EngineCheckPending({
      reconfigureMode: false,
      isReady: false,
      bootstrap: { phase: 'idle', ready: false },
    }),
    true,
  );
  assert.equal(
    isAct0EngineCheckPending({
      reconfigureMode: false,
      isReady: false,
      bootstrap: { phase: 'checking', ready: false },
    }),
    true,
  );

  // Resolved once engine check passes into downloading / importing / starting_vm / ready
  for (const phase of ['starting_engine', 'downloading', 'verifying', 'importing', 'starting_vm', 'ready']) {
    assert.equal(
      isAct0EngineCheckPending({
        reconfigureMode: false,
        isReady: phase === 'ready',
        bootstrap: { phase, ready: phase === 'ready' },
      }),
      false,
      `expected engine check not pending during ${phase}`,
    );
    assert.equal(
      canStartDirectWake({
        reconfigureMode: false,
        exiting: false,
        isReady: phase === 'ready',
        isNeedEngine: false,
        isError: false,
        bootstrap: { phase, ready: phase === 'ready', needsReboot: false },
      }),
      true,
      `expected wake allowed during ${phase}`,
    );
  }

  // Blocked while idle, checking, need_container_cli, error, needsReboot, or exiting
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: false,
      bootstrap: { phase: 'checking', ready: false },
    }),
    false,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: true,
      isError: false,
      bootstrap: { phase: 'need_container_cli', ready: false },
    }),
    false,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: true,
      bootstrap: { phase: 'error', ready: false },
    }),
    false,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: false,
      bootstrap: { phase: 'downloading', ready: false, needsReboot: true },
    }),
    false,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: false,
      bootstrap: { phase: 'downloading', ready: false, needsReboot: false },
      wslNeedsReboot: true,
    }),
    false,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: true,
      isReady: true,
      isNeedEngine: false,
      isError: false,
      bootstrap: { phase: 'ready', ready: true },
    }),
    false,
  );
});

test('evaluateAbyssBootstrapPoll detects late need_container_cli, needsReboot, and error failures while preserving progress updates', () => {
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'downloading', ready: false, percent: 42 }),
    { kind: 'progress', ready: false, percent: 42 },
  );
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'starting_vm', ready: false, percent: 90 }),
    { kind: 'progress', ready: false, percent: 90 },
  );
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'ready', ready: true, percent: 100 }),
    { kind: 'progress', ready: true, percent: 100 },
  );

  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'need_container_cli', ready: false, percent: 0 }),
    { kind: 'recover', reason: 'need_container_cli' },
  );
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'starting_vm', ready: false, needsReboot: true }),
    { kind: 'recover', reason: 'needs_reboot' },
  );
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'error', ready: false, error: 'WSL2 failed to start' }),
    { kind: 'recover', reason: 'error' },
  );
  assert.deepEqual(
    evaluateAbyssBootstrapPoll({ phase: 'idle', ready: false, error: 'WSL2 diagnostic error' }),
    { kind: 'recover', reason: 'error' },
  );
});

test('resolveBootstrapEscapeAction returns to Hi0Onboarding during unready abyss and completes once ready', () => {
  assert.equal(
    resolveBootstrapEscapeAction({ bootstrapPhase: 'abyss', bootstrapRuntimeReady: false }),
    'return_to_onboarding',
  );
  assert.equal(
    resolveBootstrapEscapeAction({ bootstrapPhase: 'abyss', bootstrapRuntimeReady: true }),
    'complete',
  );
  assert.equal(
    resolveBootstrapEscapeAction({ bootstrapPhase: 'revealing', bootstrapRuntimeReady: true }),
    'complete',
  );
  assert.equal(
    resolveBootstrapEscapeAction({ bootstrapPhase: 'docked_missions', bootstrapRuntimeReady: true }),
    'complete',
  );
});

test('WSL2 readiness gating wiring holds across Hi0Onboarding, App, and SpiritOrbDock', () => {
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');

  // Hi0Onboarding disables wake buttons while engine check is pending and guards handleDirectWakeClick
  assert.ok(onboardingSrc.includes('isAct0EngineCheckPending'));
  assert.ok(onboardingSrc.includes('canStartDirectWake'));
  assert.ok(onboardingSrc.includes('data-status="engine-checking"'));
  const wakeClickIdx = onboardingSrc.indexOf('const handleDirectWakeClick');
  assert.ok(wakeClickIdx >= 0);
  assert.ok(onboardingSrc.slice(wakeClickIdx, wakeClickIdx + 180).includes('if (!directWakeAllowed) return;'));

  // handleStartVoiceBootstrap must NOT write hi0.onboarding.v1.done early
  const startIdx = appSrc.indexOf('const handleStartVoiceBootstrap = useCallback(');
  assert.ok(startIdx >= 0);
  const startSlice = appSrc.slice(startIdx, startIdx + 700);
  assert.equal(startSlice.includes("localStorage.setItem('hi0.onboarding.v1.done'"), false);

  // handleCompleteVoiceBootstrap persists hi0.onboarding.v1.done ONLY when runtime is ready
  const completeIdx = appSrc.indexOf('const handleCompleteVoiceBootstrap = useCallback(');
  assert.ok(completeIdx >= 0);
  const completeSlice = appSrc.slice(completeIdx, completeIdx + 420);
  assert.ok(completeSlice.includes('if (waylandReady || voiceBootstrapRuntime.ready)'));
  assert.ok(completeSlice.includes("localStorage.setItem('hi0.onboarding.v1.done', 'true')"));

  // App abyss poll routes late failures back to Hi0Onboarding and stops bootstrap voice
  assert.ok(appSrc.includes('evaluateAbyssBootstrapPoll(data.bootstrap)'));
  assert.ok(appSrc.includes('handleAbortVoiceBootstrapToOnboarding'));
  assert.ok(appSrc.includes('spiritOrbDockRef.current?.stopBootstrapVoice()'));
  assert.ok(appSrc.includes('onAbortVoiceBootstrapToOnboarding={handleAbortVoiceBootstrapToOnboarding}'));

  // SpiritOrbDock Escape handler routes unready abyss back to onboarding
  assert.ok(dockSrc.includes('resolveBootstrapEscapeAction'));
  assert.ok(dockSrc.includes('onAbortVoiceBootstrapToOnboarding'));
  assert.ok(dockSrc.includes('stopBootstrapVoice:'));
});

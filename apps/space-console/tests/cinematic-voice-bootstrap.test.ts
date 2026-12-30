import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BOOTSTRAP_TRY_MISSIONS,
  DAWN_ABYSS_GREETING_BEAT_MS,
  DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS,
  DAWN_REVEAL_DURATION_MS,
  canStartDirectWake,
  evaluateAbyssBootstrapPoll,
  hasCompletedBootstrapFirstTurn,
  isAct0EngineCheckPending,
  resolveBootstrapCapsuleSubmitAction,
  resolveBootstrapEscapeAction,
  resolveBootstrapVoiceToggleAction,
  resolveOnboardingExitAction,
  shouldDismissDockedMissions,
  shouldPersistOnboardingCompletion,
  shouldPersistOnboardingOnPhaseChange,
  shouldTriggerDawnReveal,
  shouldUseBootstrapOnReconnect,
  stripOnboardingQueryParam,
} from '../src/onboarding/voice-bootstrap-state';
import { resolveInitialOnboardingGate } from '../src/onboarding/onboarding-gate';

const assetLoaderSource = `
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
  return nextLoad(url, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../src');

test('shouldTriggerDawnReveal smoothly unveils mid-greeting once runtimeReady and initial abyss speech beat complete', () => {
  // Never unveil before opening speech beat has played if turn/tools have not fired yet
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
    }),
    false,
  );

  // Never unveil while runtime is not ready even after greeting beat & tools
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: false,
      greetingBeatElapsed: true,
      firstTurnCompleted: true,
      identitySaved: true,
      dawnApplied: true,
    }),
    false,
  );

  // Smoothly unveil mid-greeting once runtimeReady + greetingBeatElapsed (without waiting for sentence end)
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: true,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
    }),
    true,
  );

  // Also unveil if firstTurnCompleted, identitySaved, or dawnApplied finishes early with runtimeReady
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: true,
      identitySaved: false,
      dawnApplied: false,
    }),
    true,
  );
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: true,
      dawnApplied: false,
    }),
    true,
  );
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: true,
    }),
    true,
  );

  // Never re-trigger outside abyss phase
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'revealing',
      runtimeReady: true,
      greetingBeatElapsed: true,
      firstTurnCompleted: true,
      identitySaved: true,
      dawnApplied: true,
    }),
    false,
  );

  assert.equal(DAWN_REVEAL_DURATION_MS, 1_050);
  assert.equal(DAWN_ABYSS_GREETING_BEAT_MS, 3_200);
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
  const voiceBridgeSrc = readFileSync(
    resolve(SRC, 'managed-agent/LiveVoiceRuntimeBridge.tsx'),
    'utf8',
  );
  const orbSrc = readFileSync(resolve(SRC, 'managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');
  const stageCss = readFileSync(resolve(SRC, 'managed-agent/managed-stage.css'), 'utf8');

  // Zero duplicate SpiritOrbDock or ZeroSpiritOrb or useLiveDuplexVoice mounts
  assert.equal((appSrc.match(/<SpiritOrbDock\b/g) ?? []).length, 1);
  assert.equal((appSrc.match(/<ZeroSpiritOrb\b/g) ?? []).length, 0);
  assert.equal((appSrc.match(/CinematicVoiceBootstrap/g) ?? []).length, 0);
  assert.equal((dockSrc.match(/<ZeroSpiritOrb\b/g) ?? []).length, 1);
  assert.equal((dockSrc.match(/useLiveDuplexVoice\(/g) ?? []).length, 0);
  assert.equal((voiceBridgeSrc.match(/useLiveDuplexVoice\(/g) ?? []).length, 1);
  assert.equal((dockSrc.match(/LazyLiveVoiceRuntimeBridge\s*=/g) ?? []).length, 1);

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

  // Hi0Onboarding Act 0 never redirects to gemini-models pricing table or legacy 4-row download card, and exempts needsReboot
  assert.equal(onboardingSrc.includes("setSetupStep('gemini-models')"), false);
  assert.ok(onboardingSrc.includes('handleVerifyGeminiKeyAndWake'));
  assert.ok(onboardingSrc.includes('data-action="wake-with-voice"'));
  assert.ok(onboardingSrc.includes('data-action="wake-silent"'));
  const act0GateIdx = onboardingSrc.indexOf('const showAct0KeyGate');
  assert.ok(act0GateIdx >= 0);
  const act0GateSlice = onboardingSrc.slice(act0GateIdx, act0GateIdx + 240);
  assert.equal(act0GateSlice.includes('!isError'), false);
  assert.ok(act0GateSlice.includes('!bootstrap?.needsReboot'));

  // Fix 2: Deterministic single-command mission launch (no dual text.input + mission_running race)
  assert.ok(appSrc.includes('launchBootstrapMission(prompt, label)'));
  assert.equal(appSrc.includes("sendBootstrapStageCue('mission_running'"), false);
  assert.ok(dockSrc.includes('launchBootstrapMission:'));
  assert.ok(voiceSrc.includes("type: 'bootstrap.launch_mission'"));

  // Fix 3: Stage occlusion adapts unified top subtitle receipt & suppresses completed sidecar
  assert.ok(dockSrc.includes('const effectiveBackdropOccluded = backdropOccluded || spatialDeliverables.length > 0;'));
  assert.ok(dockSrc.includes('deliverableOpenedTurnKeyRef'));
  assert.ok(dockSrc.includes('className="hi0-spirit-text-receipt"'));
  assert.ok(dockSrc.includes("data-occluded={effectiveBackdropOccluded ? 'true' : undefined}"));
  const sidecarIdx = dockSrc.indexOf('const showOverheadSidecarCard =');
  assert.ok(sidecarIdx >= 0);
  assert.ok(
    dockSrc
      .slice(sidecarIdx, sidecarIdx + 240)
      .includes("!(effectiveBackdropOccluded && latestSidecar?.status === 'completed')"),
  );

  // Fix 4: Mic denial during bootstrap degrades smoothly to output-only WS playback + subtitles
  assert.ok(voiceSrc.includes("sendClientAudioDiag('mic_denied_bootstrap_fallback')"));
  assert.match(
    voiceSrc,
    /activateWebSocketFallback\(\s*'bootstrap_mic_denied',\s*transportModeRef\.current === 'webrtc',?\s*\)/,
  );
  assert.ok(voiceSrc.includes('(!stream && !bootstrapActiveRef.current)'));

  // Fix 5: Bootstrap completion clears bootstrapActiveRef & notifies WS via LiveControlStateReconciler so reconnects never replay greeting
  const reconcilerSrc = readFileSync(
    resolve(SRC, 'managed-agent/live-control-state-reconciler.ts'),
    'utf8',
  );
  assert.ok(appSrc.includes('spiritOrbDockRef.current?.completeBootstrap()'));
  assert.ok(dockSrc.includes('liveVoice.completeBootstrap()'));
  assert.ok(voiceSrc.includes('controlReconcilerRef.current?.completeBootstrap('));
  assert.ok(reconcilerSrc.includes("type: 'bootstrap.complete'"));
  assert.ok(voiceSrc.includes('const stillInBootstrap = bootstrapActiveRef.current;'));

  // Completion strips ?onboarding=1 via stripOnboardingQueryParam & history.replaceState
  assert.ok(appSrc.includes('stripOnboardingQueryParam'));
  assert.ok(appSrc.includes('history.replaceState'));

  // Video audit polish: styled & abyss-hidden wallpaper credit, mid-greeting dawn beat, speaking-only anti-false-barge-in gate, and 100% shared native renderNativeCapsuleForm
  const consoleCss = readFileSync(resolve(SRC, 'console.css'), 'utf8');
  assert.ok(consoleCss.includes('.hi0-wallpaper-credit'));
  assert.ok(appSrc.includes("voiceBootstrapPhase !== 'abyss' ? <WallpaperCredit /> : null"));
  assert.ok(dockSrc.includes('DAWN_ABYSS_GREETING_BEAT_MS'));
  assert.ok(dockSrc.includes('const renderNativeCapsuleForm = () => ('));
  assert.equal(dockSrc.includes('hi0-spirit-bootstrap-capsule'), false);
  assert.equal(stageCss.includes('hi0-spirit-bootstrap-capsule'), false);
  assert.ok(voiceSrc.includes('const inSpeakerGuardWindow ='));
  assert.ok(voiceSrc.includes('if (!inSpeakerGuardWindow)'));
  assert.ok(voiceSrc.includes('dispatchGatedMicPcm'));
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

test('Spirit Orb mouse/trackpad clicks activate voice during abyss without enabling drag gestures', async () => {
  const { shouldOrbClickToggleVoice } = await import('../src/managed-agent/spirit-orb-geometry.js');
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');

  // Mouse/trackpad click (`detail > 0`) during abyss (`allowPointerClick: true`) toggles/retries Live Voice
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 1,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: false,
      liveVoiceActive: false,
      allowPointerClick: true,
    }),
    true,
  );

  // Outside abyss (`allowPointerClick` omitted/false), stray mouse clicks without pointerdown remain blocked
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 1,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: false,
      liveVoiceActive: false,
    }),
    false,
  );

  // Guard cooldown and hidden-tab checks still apply during abyss
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 1,
      handledByPointer: false,
      nowMs: 1_200,
      guardUntilMs: 1_500,
      documentHidden: false,
      liveVoiceActive: false,
      allowPointerClick: true,
    }),
    false,
  );
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 1,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: true,
      liveVoiceActive: false,
      allowPointerClick: true,
    }),
    false,
  );

  // Dragging remains disabled during abyss/revealing while pointer & click handlers toggle voice cleanly
  const pointerMoveIdx = dockSrc.indexOf('const handleOrbPointerMove =');
  assert.ok(pointerMoveIdx >= 0);
  assert.ok(dockSrc.slice(pointerMoveIdx, pointerMoveIdx + 120).includes('if (isAbyssOrRevealing) return;'));
  assert.ok(dockSrc.includes('allowPointerClick: isAbyssOrRevealing'));
});

test('Finalized assistant transcript completes bootstrap first turn even when silentMode is false or playback stalls', () => {
  // Never complete mid-greeting while speaking with zero finalized assistant turns
  assert.equal(
    hasCompletedBootstrapFirstTurn({
      phase: 'abyss',
      status: 'speaking',
      hasSpoken: true,
      assistantTurnCompletedCount: 0,
    }),
    false,
  );

  // Finalized assistant transcript completes first turn even if playback stalled in speaking state
  const firstTurnCompleted = hasCompletedBootstrapFirstTurn({
    phase: 'abyss',
    status: 'speaking',
    hasSpoken: true,
    assistantTurnCompletedCount: 1,
  });
  assert.equal(firstTurnCompleted, true);

  // Combined with runtimeReady, dawn reveal runs cleanly
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted,
      identitySaved: false,
      dawnApplied: false,
    }),
    true,
  );

  // Healthy voice transition (speaking -> listening/idle) also completes first turn
  assert.equal(
    hasCompletedBootstrapFirstTurn({
      phase: 'abyss',
      status: 'listening',
      hasSpoken: true,
      assistantTurnCompletedCount: 0,
    }),
    true,
  );

  // Outside abyss phase, first-turn detector stays false
  assert.equal(
    hasCompletedBootstrapFirstTurn({
      phase: 'docked_missions',
      status: 'idle',
      hasSpoken: true,
      assistantTurnCompletedCount: 1,
    }),
    false,
  );

  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  assert.ok(dockSrc.includes('hasCompletedBootstrapFirstTurn('));
  assert.equal(
    dockSrc.includes('assistantTurnCompletedCount >= 1 && liveVoice.silentMode'),
    false,
  );
});

test('Inactive-voice bottom capsule submit exits abyss, and recovery controls & mic-denied speaker meter are wired', () => {
  assert.equal(resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: true }), 'live_text_turn');
  assert.equal(
    resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: false }),
    'prompt_and_exit_abyss',
  );

  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');

  // Inactive-voice bottom capsule submit dispatches prompt AND exits abyss
  const submitIdx = dockSrc.indexOf('const submitWithMode = useCallback(');
  const handleSubmitIdx = dockSrc.indexOf('const handleSubmit = useCallback(');
  assert.ok(submitIdx >= 0 && handleSubmitIdx > submitIdx);
  const submitSlice = dockSrc.slice(submitIdx, handleSubmitIdx);
  assert.ok(submitSlice.includes('resolveBootstrapCapsuleSubmitAction'));
  assert.ok(submitSlice.includes('onSendPrompt(finalPromptText, resolvedMode'));
  assert.ok(submitSlice.includes('onCompleteVoiceBootstrap?.()'));

  // Visible Continue to desktop control during abyss + Retry Voice and Continue to desktop in non-API-key voice error alert
  assert.ok(dockSrc.includes('className="hi0-spirit-bootstrap-exit"'));
  const alertIdx = dockSrc.indexOf('className="hi0-spirit-dock__voice-alert"');
  assert.ok(alertIdx >= 0);
  const alertSlice = dockSrc.slice(alertIdx, alertIdx + 1800);
  assert.ok(alertSlice.includes("t('managed.voice.retry')"));
  assert.ok(alertSlice.includes("t('onboarding.voice.continueToDesktop')"));

  // Mic denial during bootstrap starts vocal meter speaker RMS loop and records micDeniedAt to focus bottom capsule
  const micDeniedIdx = voiceSrc.indexOf("sendClientAudioDiag('mic_denied_bootstrap_fallback')");
  assert.ok(micDeniedIdx >= 0);
  const micDeniedSlice = voiceSrc.slice(micDeniedIdx, micDeniedIdx + 420);
  assert.ok(micDeniedSlice.includes('micDeniedAt: Date.now()'));
  assert.ok(micDeniedSlice.includes('ensureVocalMeterStarted()'));
  assert.match(
    micDeniedSlice,
    /await activateWebSocketFallback\(\s*'bootstrap_mic_denied',\s*transportModeRef\.current === 'webrtc',?\s*\)/,
  );
  assert.ok(dockSrc.includes('liveVoice.bootstrapSignal.micDeniedAt !== null'));
});

test('shouldTriggerDawnReveal supports voiceFallbackReady for no-voice, voice-error, and startup-timeout fallback', () => {
  // Never unveil before runtimeReady even when voiceFallbackReady is true
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: false,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceFallbackReady: true,
    }),
    false,
  );

  // Unveil as soon as runtimeReady becomes true when voiceFallbackReady is true (without speech/turn signals)
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceFallbackReady: true,
    }),
    true,
  );

  // Still waits for greeting beat / turn / tool signals when voiceFallbackReady is false
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceFallbackReady: false,
    }),
    false,
  );

  // Never re-triggers outside abyss phase
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'revealing',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceFallbackReady: true,
    }),
    false,
  );

  assert.ok(DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS > DAWN_ABYSS_GREETING_BEAT_MS);
});

test('No-voice Act 1 entry, voice-error fallback reveal, progress ring, and gated error toast exit are wired', () => {
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');

  // Hi0Onboarding passes skipLiveVoice from handleAct0BrainSaved (!summary.includesLiveVoice) and handleSkipAct0 (true)
  const brainSavedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  const skipAct0Idx = onboardingSrc.indexOf('const handleSkipAct0 = useCallback(');
  assert.ok(brainSavedIdx >= 0 && skipAct0Idx > brainSavedIdx);
  const brainSavedSlice = onboardingSrc.slice(brainSavedIdx, skipAct0Idx);
  assert.ok(brainSavedSlice.includes('skipLiveVoice: !summary.includesLiveVoice'));
  const skipAct0Slice = onboardingSrc.slice(skipAct0Idx, skipAct0Idx + 500);
  assert.ok(skipAct0Slice.includes('skipLiveVoice: true'));

  // App.tsx forwards skipLiveVoice to SpiritOrbDock.startBootstrapVoice
  const startIdx = appSrc.indexOf('const handleStartVoiceBootstrap = useCallback(');
  const replayIdx = appSrc.indexOf('const handleReplayVoiceBootstrap = useCallback(', startIdx);
  assert.ok(startIdx >= 0 && replayIdx > startIdx);
  const startSlice = appSrc.slice(startIdx, replayIdx);
  assert.ok(startSlice.includes('skipLiveVoice: Boolean(opts.skipLiveVoice)'));

  // SpiritOrbDock.startBootstrapVoice returns before liveStartVoice when skipLiveVoice is true
  const imperativeIdx = dockSrc.indexOf('useImperativeHandle(');
  assert.ok(imperativeIdx >= 0);
  const dockStartIdx = dockSrc.indexOf('startBootstrapVoice:', imperativeIdx);
  const dockLaunchIdx = dockSrc.indexOf('launchBootstrapMission:', dockStartIdx);
  assert.ok(dockStartIdx >= 0 && dockLaunchIdx > dockStartIdx);
  const dockStartSlice = dockSrc.slice(dockStartIdx, dockLaunchIdx);
  const skipReturnIdx = dockStartSlice.indexOf('if (skipLiveVoice)');
  const liveStartIdx = dockStartSlice.indexOf('void liveStartVoice(');
  assert.ok(skipReturnIdx >= 0 && liveStartIdx > skipReturnIdx);
  assert.ok(dockStartSlice.includes('setBootstrapVoiceFallbackReady(skipLiveVoice)'));

  // SpiritOrbDock arms voiceFallbackReady on skipLiveVoice, voice error, or bounded timeout and passes it to shouldTriggerDawnReveal
  assert.ok(dockSrc.includes('DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS'));
  assert.ok(dockSrc.includes('voiceFallbackReady: bootstrapVoiceFallbackReady'));

  // Runtime progress ring shows during unready abyss in no-voice mode or on voice error / fallback
  const progressIdx = dockSrc.indexOf('const showBootstrapProgressRing =');
  assert.ok(progressIdx >= 0);
  const progressSlice = dockSrc.slice(progressIdx, progressIdx + 260);
  assert.ok(progressSlice.includes('bootstrapSkipLiveVoice'));
  assert.ok(progressSlice.includes('visibleVoiceError'));
  assert.ok(progressSlice.includes('bootstrapVoiceFallbackReady'));

  // Voice error toast Continue to desktop button routes through handleBootstrapExitAction (resolveBootstrapEscapeAction),
  // never calling onCompleteVoiceBootstrap directly before runtime readiness
  const exitActionIdx = dockSrc.indexOf('const handleBootstrapExitAction = useCallback(');
  assert.ok(exitActionIdx >= 0);
  const exitActionSlice = dockSrc.slice(exitActionIdx, exitActionIdx + 420);
  assert.ok(exitActionSlice.includes('resolveBootstrapEscapeAction'));
  assert.ok(exitActionSlice.includes("action === 'return_to_onboarding'"));
  assert.ok(exitActionSlice.includes('onAbortVoiceBootstrapToOnboarding?.()'));

  const alertIdx = dockSrc.indexOf('className="hi0-spirit-dock__voice-alert"');
  assert.ok(alertIdx >= 0);
  const alertSlice = dockSrc.slice(alertIdx, alertIdx + 1800);
  assert.ok(alertSlice.includes('onClick={handleBootstrapExitAction}'));
  assert.equal(alertSlice.includes('onClick={onCompleteVoiceBootstrap}'), false);
});

test('Act 2 dawn reveal persists onboarding once per run and resolves reload gate to done', () => {
  // Never persist during abyss or revealing, or before runtime is ready
  assert.equal(
    shouldPersistOnboardingOnPhaseChange({
      prevPhase: 'abyss',
      nextPhase: 'revealing',
      runtimeReady: true,
      alreadyPersisted: false,
    }),
    false,
  );
  assert.equal(
    shouldPersistOnboardingOnPhaseChange({
      prevPhase: 'revealing',
      nextPhase: 'docked_missions',
      runtimeReady: false,
      alreadyPersisted: false,
    }),
    false,
  );

  // Persist on revealing -> docked_missions once runtime is ready
  assert.equal(
    shouldPersistOnboardingOnPhaseChange({
      prevPhase: 'revealing',
      nextPhase: 'docked_missions',
      runtimeReady: true,
      alreadyPersisted: false,
    }),
    true,
  );

  // Never double-persist in the same run
  assert.equal(
    shouldPersistOnboardingOnPhaseChange({
      prevPhase: 'revealing',
      nextPhase: 'docked_missions',
      runtimeReady: true,
      alreadyPersisted: true,
    }),
    false,
  );

  // Reloading after stripping ?onboarding=1 and setting hi0.onboarding.v1.done resolves to 'done'
  const cleanedPath = stripOnboardingQueryParam('http://127.0.0.1:17700/?onboarding=1&tab=home');
  assert.equal(cleanedPath, '/?tab=home');
  const cleanedSearch = new URL(cleanedPath!, 'http://127.0.0.1:17700').search;
  assert.equal(
    resolveInitialOnboardingGate({ search: '?onboarding=1&tab=home', doneFlag: null }),
    'open',
  );
  assert.equal(
    resolveInitialOnboardingGate({ search: cleanedSearch, doneFlag: 'true' }),
    'done',
  );

  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');
  assert.ok(appSrc.includes('onBootstrapPhaseChange={handleBootstrapPhaseChange}'));
  assert.ok(appSrc.includes('shouldPersistOnboardingOnPhaseChange('));
  assert.ok(appSrc.includes('onboardingCompletionPersistedRef.current'));
  // handleReplayVoiceBootstrap resets the per-run guard without removing hi0.onboarding.v1.done
  const replayIdx = appSrc.indexOf('const handleReplayVoiceBootstrap = useCallback(');
  assert.ok(replayIdx >= 0);
  const replaySlice = appSrc.slice(replayIdx, replayIdx + 700);
  assert.ok(replaySlice.includes('onboardingCompletionPersistedRef.current = false'));
  assert.equal(replaySlice.includes("localStorage.removeItem('hi0.onboarding.v1.done')"), false);
});

test('docked_missions pills dismiss on finalized user speech, desktop occlusion, or capsule text submit', () => {
  const abyssCaption = { text: 'Call me Alex', final: true, updatedAt: 1_000 };

  // Never dismiss outside docked_missions
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'abyss',
      userCaption: { text: 'Hello', final: true, updatedAt: 2_000 },
      userCaptionBaseline: null,
      backdropOccluded: true,
      backdropOccludedBaseline: false,
    }),
    null,
  );

  // Stale caption carried over from abyss must NOT immediately dismiss pills
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'docked_missions',
      userCaption: abyssCaption,
      userCaptionBaseline: abyssCaption,
      backdropOccluded: false,
      backdropOccludedBaseline: false,
    }),
    null,
  );

  // Non-final interim speech must NOT dismiss pills yet
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'docked_missions',
      userCaption: { text: 'What is the', final: false, updatedAt: 2_000 },
      userCaptionBaseline: abyssCaption,
      backdropOccluded: false,
      backdropOccludedBaseline: false,
    }),
    null,
  );

  // New finalized user voice turn dismisses pills
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'docked_missions',
      userCaption: { text: 'What is the weather in Tokyo?', final: true, updatedAt: 2_500 },
      userCaptionBaseline: abyssCaption,
      backdropOccluded: false,
      backdropOccludedBaseline: false,
    }),
    'user_speech',
  );

  // Desktop occlusion (backdropOccluded becoming true) dismisses pills
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'docked_missions',
      userCaption: abyssCaption,
      userCaptionBaseline: abyssCaption,
      backdropOccluded: true,
      backdropOccludedBaseline: false,
    }),
    'backdrop_occluded',
  );

  // Already occluded on enter does not immediately dismiss
  assert.equal(
    shouldDismissDockedMissions({
      bootstrapPhase: 'docked_missions',
      userCaption: null,
      userCaptionBaseline: null,
      backdropOccluded: true,
      backdropOccludedBaseline: true,
    }),
    null,
  );

  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');
  assert.ok(dockSrc.includes('shouldDismissDockedMissions('));
  assert.ok(
    dockSrc.includes('liveVoice.completeBootstrap({ userTranscript: dockedMissionsUserCaption?.text })'),
  );
  const submitIdx = dockSrc.indexOf('const submitWithMode = useCallback(');
  const handleSubmitIdx = dockSrc.indexOf('const handleSubmit = useCallback(');
  const submitSlice = dockSrc.slice(submitIdx, handleSubmitIdx);
  assert.ok(submitSlice.includes("bootstrapPhase === 'docked_missions'"));
  assert.ok(submitSlice.includes('liveVoice.completeBootstrap()'));
  assert.ok(voiceSrc.includes('userTranscript?: string'));
});

test('missing-key voice error toast preserves retry, bootstrap exit, and close buttons and onOpenAgentSettings exits active voiceBootstrapPhase', () => {
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');

  // SpiritOrbDock voice error toast renders Configure key alongside Retry, gated bootstrap exit, and close button
  const alertIdx = dockSrc.indexOf('className="hi0-spirit-dock__voice-alert"');
  assert.ok(alertIdx >= 0, 'SpiritOrbDock must render voice error alert toast');
  const alertSlice = dockSrc.slice(alertIdx, alertIdx + 1_600);
  assert.ok(
    alertSlice.includes("liveVoice.errorCode === 'gemini_api_key_required'"),
    'Voice error toast must check gemini_api_key_required',
  );
  assert.ok(
    alertSlice.includes("t('managed.voice.configureKey')"),
    'Voice error toast must render Configure key button for missing key errors',
  );
  // Configure key branch must close with `: null}` rather than hiding Retry / bootstrap exit / close in an else branch
  const configureKeyIdx = alertSlice.indexOf("t('managed.voice.configureKey')");
  const retryIdx = alertSlice.indexOf("t('managed.voice.retry')");
  const bootstrapExitIdx = alertSlice.indexOf('onClick={handleBootstrapExitAction}');
  const closeIdx = alertSlice.indexOf("aria-label={t('common.close')}");
  assert.ok(configureKeyIdx > 0 && retryIdx > configureKeyIdx);
  assert.ok(bootstrapExitIdx > retryIdx);
  assert.ok(closeIdx > bootstrapExitIdx);
  assert.ok(
    alertSlice.slice(configureKeyIdx, retryIdx).includes(') : null}'),
    'Configure key CTA must be rendered alongside Retry, bootstrap exit, and close buttons',
  );
  assert.match(
    alertSlice.slice(retryIdx, bootstrapExitIdx),
    /isBootstrapActive\s*&&\s*\(onCompleteVoiceBootstrap\s*\|\|\s*onAbortVoiceBootstrapToOnboarding\)/,
    'Bootstrap exit button must remain gated by isBootstrapActive and exit callbacks',
  );

  // App.tsx onOpenAgentSettings exits active voiceBootstrapPhase before opening Settings or Onboarding
  assert.ok(
    appSrc.includes('onOpenAgentSettings={handleOpenAgentSettingsFromOrb}'),
    'SpiritOrbDock must receive handleOpenAgentSettingsFromOrb as onOpenAgentSettings',
  );
  const handlerIdx = appSrc.indexOf('const handleOpenAgentSettingsFromOrb = useCallback(');
  assert.ok(handlerIdx >= 0, 'App.tsx must define handleOpenAgentSettingsFromOrb');
  const handlerSlice = appSrc.slice(handlerIdx, handlerIdx + 700);
  assert.ok(handlerSlice.includes("voiceBootstrapPhaseRef.current !== 'inactive'"));
  assert.ok(handlerSlice.includes('onboardingWakeExitTimerRef.current'));
  assert.ok(handlerSlice.includes('window.clearTimeout(onboardingWakeExitTimerRef.current)'));
  assert.ok(handlerSlice.includes('spiritOrbDockRef.current?.stopBootstrapVoice()'));
  assert.ok(handlerSlice.includes("voiceBootstrapPhaseRef.current = 'inactive'"));
  assert.ok(handlerSlice.includes("setVoiceBootstrapPhase('inactive')"));
  assert.ok(handlerSlice.includes("openSettingsAt('agent')"));
  assert.ok(handlerSlice.includes("openOnboardingSetup('login')"));
});

test('abyss dock root scopes dark theme and bootstrap exit button uses canonical focus ring token', () => {
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const stageCss = readFileSync(resolve(SRC, 'managed-agent/managed-stage.css'), 'utf8');

  // Root .hi0-spirit-dock (`ref={rootRef}`) scopes dark theme during abyss and revealing phases
  const rootDockIdx = dockSrc.indexOf('ref={rootRef}');
  assert.ok(rootDockIdx >= 0);
  const rootDockEndIdx = dockSrc.indexOf('>', rootDockIdx);
  assert.ok(rootDockEndIdx > rootDockIdx);
  const rootDockTag = dockSrc.slice(rootDockIdx, rootDockEndIdx);
  assert.ok(rootDockTag.includes('className="hi0-spirit-dock"'));
  assert.ok(rootDockTag.includes("data-hi0-theme={isAbyssOrRevealing ? 'dark' : undefined}"));

  // .hi0-spirit-bootstrap-exit:focus-visible uses canonical --hi0-focus-ring rather than undefined --hi0-accent-ring
  const exitFocusIdx = stageCss.indexOf('.hi0-spirit-bootstrap-exit:focus-visible');
  assert.ok(exitFocusIdx >= 0);
  const exitFocusEndIdx = stageCss.indexOf('}', exitFocusIdx);
  assert.ok(exitFocusEndIdx > exitFocusIdx);
  const exitFocusRule = stageCss.slice(exitFocusIdx, exitFocusEndIdx + 1);
  assert.ok(exitFocusRule.includes('var(--hi0-focus-ring)'));
  assert.equal(exitFocusRule.includes('--hi0-accent-ring'), false);
  assert.equal(stageCss.includes('--hi0-accent-ring'), false);
});

test('External MCP and BYOK onboarding exits block on unready checks/errors, route to abyss while provisioning, and complete when ready or reconfiguring', () => {
  // 1. Blocked during idle, checking, need_container_cli, error, and needsReboot
  const blockedCases = [
    { label: 'idle', bootstrap: { phase: 'idle', ready: false }, isNeedEngine: false, isError: false },
    { label: 'checking', bootstrap: { phase: 'checking', ready: false }, isNeedEngine: false, isError: false },
    {
      label: 'need_container_cli',
      bootstrap: { phase: 'need_container_cli', ready: false },
      isNeedEngine: true,
      isError: false,
    },
    { label: 'error', bootstrap: { phase: 'error', ready: false }, isNeedEngine: false, isError: true },
    {
      label: 'needsReboot',
      bootstrap: { phase: 'downloading', ready: false, needsReboot: true },
      isNeedEngine: false,
      isError: false,
    },
  ];
  for (const c of blockedCases) {
    const directWakeAllowed = canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: c.isNeedEngine,
      isError: c.isError,
      bootstrap: c.bootstrap,
    });
    assert.equal(directWakeAllowed, false, `expected directWakeAllowed=false during ${c.label}`);
    assert.equal(
      resolveOnboardingExitAction({
        reconfigureMode: false,
        directWakeAllowed,
        isReady: false,
        hasVoiceBootstrap: true,
      }),
      'block',
      `expected onboarding exit to block during ${c.label}`,
    );
  }

  // 2. Route to Act 1 abyss during active provisioning (downloading, verifying, importing, starting_engine, starting_vm)
  for (const phase of ['starting_engine', 'downloading', 'verifying', 'importing', 'starting_vm']) {
    const directWakeAllowed = canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: false,
      bootstrap: { phase, ready: false, needsReboot: false },
    });
    assert.equal(directWakeAllowed, true, `expected directWakeAllowed=true during ${phase}`);
    assert.equal(
      resolveOnboardingExitAction({
        reconfigureMode: false,
        directWakeAllowed,
        isReady: false,
        hasVoiceBootstrap: true,
      }),
      'abyss',
      `expected onboarding exit to enter abyss during ${phase}`,
    );
  }

  // 3. Complete immediately when runtime is ready or reconfigureMode is true
  assert.equal(
    resolveOnboardingExitAction({
      reconfigureMode: false,
      directWakeAllowed: true,
      isReady: true,
      hasVoiceBootstrap: true,
    }),
    'complete',
  );
  assert.equal(
    resolveOnboardingExitAction({
      reconfigureMode: true,
      directWakeAllowed: false,
      isReady: false,
      hasVoiceBootstrap: true,
    }),
    'complete',
  );

  // 4. App.tsx onComplete completion persistence guard
  assert.equal(
    shouldPersistOnboardingCompletion({
      reconfigureMode: false,
      waylandReady: false,
      bootstrapRuntimeReady: false,
    }),
    false,
  );
  assert.equal(
    shouldPersistOnboardingCompletion({
      reconfigureMode: true,
      waylandReady: false,
      bootstrapRuntimeReady: false,
    }),
    true,
  );
  assert.equal(
    shouldPersistOnboardingCompletion({
      reconfigureMode: false,
      waylandReady: true,
      bootstrapRuntimeReady: false,
    }),
    true,
  );
  assert.equal(
    shouldPersistOnboardingCompletion({
      reconfigureMode: false,
      waylandReady: false,
      bootstrapRuntimeReady: true,
    }),
    true,
  );

  // 5. Source wiring across Hi0Onboarding, OnboardingModelSystemStep, and App.tsx
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');
  const modelSysSrc = readFileSync(resolve(SRC, 'onboarding/OnboardingModelSystemStep.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');

  const coordIdx = onboardingSrc.indexOf('const runCoordinatedExit = useCallback(');
  const enterIdx = onboardingSrc.indexOf('const handleEnterDesktop = useCallback(', coordIdx);
  assert.ok(coordIdx >= 0 && enterIdx > coordIdx);
  const coordSlice = onboardingSrc.slice(coordIdx, enterIdx);
  assert.ok(coordSlice.includes('executeOnboardingExit('));
  assert.ok(coordSlice.includes('ensureSpaceInitialized'));
  const enterSlice = onboardingSrc.slice(enterIdx, enterIdx + 300);
  assert.ok(enterSlice.includes('runCoordinatedExit('));
  assert.ok(enterSlice.includes('silent: true'));
  assert.ok(enterSlice.includes('skipLiveVoice: true'));
  const exitCoordinatorSrc = readFileSync(resolve(SRC, 'onboarding/exit-coordinator.ts'), 'utf8');
  assert.ok(exitCoordinatorSrc.includes('resolveOnboardingExitAction('));
  assert.ok(exitCoordinatorSrc.includes("if (baseAction === 'block')"));
  assert.ok(exitCoordinatorSrc.includes("if (exitAction === 'abyss' && onStartVoiceBootstrap)"));

  const extIdx = onboardingSrc.indexOf('const handleUseExternalAgentEnter = useCallback(');
  assert.ok(extIdx >= 0);
  const extSlice = onboardingSrc.slice(extIdx, extIdx + 650);
  assert.ok(extSlice.includes('if (!reconfigureMode && !directWakeAllowed) return;'));
  assert.ok(extSlice.includes("'/api/system/external-agent-access'"));
  assert.ok(extSlice.includes('handleEnterDesktop();'));

  const byoChoiceIdx = onboardingSrc.indexOf('data-choice="byo-agent"');
  assert.ok(byoChoiceIdx >= 0);
  const byoChoiceSlice = onboardingSrc.slice(byoChoiceIdx, byoChoiceIdx + 220);
  assert.ok(byoChoiceSlice.includes('wizardExitBlocked'));

  const modelStepIdx = onboardingSrc.indexOf('<OnboardingModelSystemStep');
  assert.ok(modelStepIdx >= 0);
  const modelStepSlice = onboardingSrc.slice(modelStepIdx, modelStepIdx + 480);
  assert.ok(modelStepSlice.includes('finishDisabled={exiting || wakingToAbyss || wizardExitBlocked}'));
  assert.ok(modelStepSlice.includes('onFinish={handleEnterDesktop}'));
  assert.ok(modelSysSrc.includes('disabled={submitting || finishDisabled}'));

  const footerCtaIdx = onboardingSrc.indexOf('className="hi0-os-ob__cta"');
  assert.ok(footerCtaIdx >= 0);
  const footerSlice = onboardingSrc.slice(footerCtaIdx, footerCtaIdx + 1200);
  assert.ok(footerSlice.includes('footerExitBlocked'));
  assert.ok(footerSlice.includes('wizardExitBlocked'));

  const completeExitIdx = appSrc.indexOf('const completeOnboardingExit = useCallback(() => {');
  assert.ok(completeExitIdx >= 0);
  const completeExitSlice = appSrc.slice(completeExitIdx, completeExitIdx + 1400);
  const guardIdx = completeExitSlice.indexOf('shouldPersistOnboardingCompletion(');
  const doneIdx = completeExitSlice.indexOf("localStorage.setItem('hi0.onboarding.v1.done', 'true')");
  const postIdx = completeExitSlice.indexOf("'/api/space/voice-bootstrap/complete'");
  assert.ok(guardIdx >= 0 && doneIdx > guardIdx && postIdx > doneIdx);
  assert.ok(appSrc.includes('onComplete={completeOnboardingExit}'));
});

test('onStartVoiceSession shares onboarding completion persistence and URL cleanup while still triggering live voice', () => {
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');

  const completeExitIdx = appSrc.indexOf('const completeOnboardingExit = useCallback(() => {');
  assert.ok(completeExitIdx >= 0);
  const completeExitSlice = appSrc.slice(completeExitIdx, completeExitIdx + 1400);
  const guardIdx = completeExitSlice.indexOf('shouldPersistOnboardingCompletion(');
  const doneIdx = completeExitSlice.indexOf("localStorage.setItem('hi0.onboarding.v1.done', 'true')");
  const postIdx = completeExitSlice.indexOf("'/api/space/voice-bootstrap/complete'");
  assert.ok(guardIdx >= 0 && doneIdx > guardIdx && postIdx > doneIdx);
  assert.ok(completeExitSlice.includes('stripOnboardingQueryParam(window.location.href)'));
  assert.ok(completeExitSlice.includes('window.history.replaceState'));
  assert.equal(completeExitSlice.includes('setAutoStartVoiceSeq'), false);

  assert.ok(appSrc.includes('onComplete={completeOnboardingExit}'));

  const startVoiceIdx = appSrc.indexOf('onStartVoiceSession={() => {');
  assert.ok(startVoiceIdx >= 0);
  const startVoiceSlice = appSrc.slice(startVoiceIdx, startVoiceIdx + 200);
  assert.ok(startVoiceSlice.includes('completeOnboardingExit()'));
  assert.ok(startVoiceSlice.includes('setAutoStartVoiceSeq((prev) => prev + 1);'));
});

test('resolveBootstrapVoiceToggleAction and shouldUseBootstrapOnReconnect gate unconfigured clicks, Act 3 retries, and post-greeting reconnects', () => {
  // 1. Unconfigured clicks ALWAYS open Agent Settings regardless of bootstrap phase or voice state
  for (const bootstrapPhase of ['abyss', 'revealing', 'docked_missions', 'inactive'] as const) {
    for (const liveVoiceActive of [false, true]) {
      for (const silentMode of [false, true]) {
        for (const bootstrapGreetingStarted of [false, true]) {
          assert.equal(
            resolveBootstrapVoiceToggleAction({
              configured: false,
              bootstrapPhase,
              liveVoiceActive,
              silentMode,
              bootstrapGreetingStarted,
            }),
            'open_settings',
            `Expected open_settings when unconfigured in ${bootstrapPhase} (active=${liveVoiceActive}, silent=${silentMode}, greeted=${bootstrapGreetingStarted})`,
          );
        }
      }
    }
  }

  // 2. Configured pre-greeting Act 1 (abyss) keeps bootstrap: true when inactive or in silentMode
  assert.equal(
    resolveBootstrapVoiceToggleAction({
      configured: true,
      bootstrapPhase: 'abyss',
      liveVoiceActive: false,
      silentMode: false,
      bootstrapGreetingStarted: false,
    }),
    'start_bootstrap_voice',
  );
  assert.equal(
    resolveBootstrapVoiceToggleAction({
      configured: true,
      bootstrapPhase: 'abyss',
      liveVoiceActive: true,
      silentMode: true,
      bootstrapGreetingStarted: false,
    }),
    'start_bootstrap_voice',
  );

  // 3. Configured post-greeting abyss, revealing, or docked_missions starts normal voice (bootstrap: false) and completes bootstrap
  for (const input of [
    {
      bootstrapPhase: 'abyss' as const,
      liveVoiceActive: false,
      silentMode: false,
      bootstrapGreetingStarted: true,
    },
    {
      bootstrapPhase: 'abyss' as const,
      liveVoiceActive: true,
      silentMode: true,
      bootstrapGreetingStarted: true,
    },
    {
      bootstrapPhase: 'revealing' as const,
      liveVoiceActive: false,
      silentMode: false,
      bootstrapGreetingStarted: false,
    },
    {
      bootstrapPhase: 'revealing' as const,
      liveVoiceActive: true,
      silentMode: true,
      bootstrapGreetingStarted: true,
    },
    {
      bootstrapPhase: 'docked_missions' as const,
      liveVoiceActive: false,
      silentMode: false,
      bootstrapGreetingStarted: false,
    },
    {
      bootstrapPhase: 'docked_missions' as const,
      liveVoiceActive: true,
      silentMode: true,
      bootstrapGreetingStarted: true,
    },
  ]) {
    assert.equal(
      resolveBootstrapVoiceToggleAction({
        configured: true,
        ...input,
      }),
      'start_normal_voice_and_complete_bootstrap',
      `Expected normal voice + complete bootstrap for ${JSON.stringify(input)}`,
    );
  }

  // 4. Configured active audible bootstrap toggles active voice; inactive delegates to normal toggle
  for (const bootstrapPhase of ['abyss', 'revealing', 'docked_missions'] as const) {
    assert.equal(
      resolveBootstrapVoiceToggleAction({
        configured: true,
        bootstrapPhase,
        liveVoiceActive: true,
        silentMode: false,
        bootstrapGreetingStarted: true,
      }),
      'toggle_active_voice',
    );
  }
  assert.equal(
    resolveBootstrapVoiceToggleAction({
      configured: true,
      bootstrapPhase: 'inactive',
      liveVoiceActive: false,
      silentMode: false,
      bootstrapGreetingStarted: false,
    }),
    'delegate_normal_toggle',
  );

  // 5. shouldUseBootstrapOnReconnect keeps ?bootstrap=1 only for pre-greeting abyss reconnects
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: 'abyss',
      greetingStarted: false,
    }),
    true,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: undefined,
      greetingStarted: false,
    }),
    true,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: 'abyss',
      greetingStarted: true,
    }),
    false,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: 'revealing',
      greetingStarted: false,
    }),
    false,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: 'docked_missions',
      greetingStarted: false,
    }),
    false,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: true,
      bootstrapPhase: 'inactive',
      greetingStarted: false,
    }),
    false,
  );
  assert.equal(
    shouldUseBootstrapOnReconnect({
      bootstrapActive: false,
      bootstrapPhase: 'abyss',
      greetingStarted: false,
    }),
    false,
  );

  // 6. SpiritOrbDock.tsx wiring: config check precedes mic prewarm/start, and Act 3 retries pass bootstrap: false + completeBootstrap
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const toggleStart = dockSrc.indexOf('const handleToggleVoice = useCallback(');
  const primaryStart = dockSrc.indexOf('const handleOrbPrimaryAction = useCallback(');
  assert.ok(toggleStart >= 0 && primaryStart > toggleStart);
  const toggleBody = dockSrc.slice(toggleStart, primaryStart);

  assert.ok(toggleBody.includes('resolveBootstrapVoiceToggleAction('));
  const openSettingsIdx = toggleBody.indexOf("if (toggleAction === 'open_settings')");
  const prewarmIdx = toggleBody.indexOf('livePrewarmMic(');
  const startVoiceIdx = toggleBody.indexOf('liveStartVoice(');
  assert.ok(
    openSettingsIdx >= 0 && prewarmIdx > openSettingsIdx && startVoiceIdx > openSettingsIdx,
    'Unconfigured open_settings guard must precede livePrewarmMic and liveStartVoice',
  );
  const normalBranchIdx = toggleBody.indexOf(
    "if (toggleAction === 'start_normal_voice_and_complete_bootstrap')",
  );
  assert.ok(normalBranchIdx >= 0);
  const normalBranch = toggleBody.slice(normalBranchIdx, normalBranchIdx + 500);
  assert.ok(normalBranch.includes('liveVoice.completeBootstrap()'));
  assert.ok(normalBranch.includes('onCompleteVoiceBootstrap?.()'));
  assert.ok(normalBranch.includes('bootstrap: false'));
  assert.ok(dockSrc.includes('bootstrapPhase={bootstrapPhase}'));
});


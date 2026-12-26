import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BOOTSTRAP_TRY_MISSIONS,
  DAWN_ABYSS_GREETING_BEAT_MS,
  DAWN_REVEAL_DURATION_MS,
  canStartDirectWake,
  evaluateAbyssBootstrapPoll,
  hasCompletedBootstrapFirstTurn,
  isAct0EngineCheckPending,
  isTerminalBootstrapVoiceFailure,
  resolveBootstrapCapsuleSubmitAction,
  resolveBootstrapEscapeAction,
  shouldShowBootstrapProgressRing,
  shouldTriggerDawnReveal,
  stripOnboardingQueryParam,
} from '../src/onboarding/voice-bootstrap-state';

(globalThis as { React?: unknown }).React = React;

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
  assert.match(
    voiceSrc,
    /activateWebSocketFallback\(\s*'bootstrap_mic_denied',\s*transportModeRef\.current === 'webrtc',?\s*\)/,
  );
  assert.ok(voiceSrc.includes('(!stream && !bootstrapActiveRef.current)'));

  // Fix 5: Bootstrap completion clears bootstrapActiveRef & notifies WS so reconnects never replay greeting
  assert.ok(appSrc.includes('spiritOrbDockRef.current?.completeBootstrap()'));
  assert.ok(dockSrc.includes('liveVoice.completeBootstrap()'));
  assert.ok(voiceSrc.includes("type: 'bootstrap.complete'"));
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
  const { shouldOrbClickToggleVoice } = await import('../src/managed-agent/SpiritOrbDock.js');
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

test('shouldTriggerDawnReveal, shouldShowBootstrapProgressRing, and isTerminalBootstrapVoiceFailure support silent bootstrap and terminal Live Voice fallback', () => {
  // Silent bootstrap never unveils before runtimeReady, but unveils immediately once runtimeReady is true
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: false,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      silentBootstrap: true,
    }),
    false,
  );
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      silentBootstrap: true,
    }),
    true,
  );

  // Terminal Live Voice failure (`voiceUnavailable`) never unveils before runtimeReady, but unveils immediately once runtimeReady is true
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: false,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceUnavailable: true,
    }),
    false,
  );
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      greetingBeatElapsed: false,
      firstTurnCompleted: false,
      identitySaved: false,
      dawnApplied: false,
      voiceUnavailable: true,
    }),
    true,
  );

  // Progress ring shows immediately in silent mode or on voiceUnavailable while !runtimeReady,
  // but stays hidden during normal voice greeting until firstTurnCompleted
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'abyss',
      runtimeReady: false,
      firstTurnCompleted: false,
      silentBootstrap: true,
    }),
    true,
  );
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'abyss',
      runtimeReady: false,
      firstTurnCompleted: false,
      voiceUnavailable: true,
    }),
    true,
  );
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'abyss',
      runtimeReady: false,
      firstTurnCompleted: false,
      silentBootstrap: false,
      voiceUnavailable: false,
    }),
    false,
  );
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'abyss',
      runtimeReady: false,
      firstTurnCompleted: true,
    }),
    true,
  );
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted: true,
      silentBootstrap: true,
      voiceUnavailable: true,
    }),
    false,
  );
  assert.equal(
    shouldShowBootstrapProgressRing({
      phase: 'revealing',
      runtimeReady: false,
      firstTurnCompleted: true,
      silentBootstrap: true,
    }),
    false,
  );

  // Terminal Live Voice failure detector catches error status, gemini_api_key_required, and close code 4400
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'error' }), true);
  assert.equal(
    isTerminalBootstrapVoiceFailure({ status: 'idle', errorCode: 'gemini_api_key_required' }),
    true,
  );
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'idle', closeCode: 4400 }), true);
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'connecting' }), false);
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'speaking' }), false);
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'listening' }), false);
  assert.equal(isTerminalBootstrapVoiceFailure({ status: 'idle' }), false);
});

test('SpiritOrbDock renders WSL2 progress ring immediately in silent bootstrap, non-Gemini mode, and terminal Live Voice failure, and skips doomed Live Voice WS', async () => {
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const baseProps = {
    visible: true,
    configured: true,
    bootstrapPhase: 'abyss' as const,
    bootstrapRuntimeReady: false,
    session: null,
    lastError: null,
    onSendPrompt: () => undefined,
    onCancel: () => Promise.resolve(),
    onAnswerQuestion: () => Promise.resolve(),
    onCreateNewSession: () => Promise.resolve(),
    onOpenFullActivitySession: () => undefined,
    onOpenAgentSettings: () => undefined,
  };

  // 1. Silent bootstrap (e.g. Act 0 skip or wake-silent) renders progress ring & status immediately
  const silentHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      ...baseProps,
      configured: false,
      bootstrapSilent: true,
      bootstrapRuntimePercent: 38,
    }),
  );
  assert.ok(silentHtml.includes('hi0-spirit-bootstrap-ring'));
  assert.ok(silentHtml.includes('hi0-spirit-bootstrap-status'));
  assert.ok(silentHtml.includes('38%'));

  // 2. Non-Gemini provider configured (`geminiKeyConfigured: false`) renders progress ring immediately
  const nonGeminiHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      ...baseProps,
      geminiKeyConfigured: false,
      bootstrapRuntimePercent: 45,
    }),
  );
  assert.ok(nonGeminiHtml.includes('hi0-spirit-bootstrap-ring'));
  assert.ok(nonGeminiHtml.includes('45%'));

  // 3. Voice-enabled bootstrap with terminal Live Voice error unlocks progress ring immediately
  const voiceErrorHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      ...baseProps,
      bootstrapSilent: false,
      geminiKeyConfigured: true,
      liveVoiceStatus: 'error',
      bootstrapRuntimePercent: 62,
    }),
  );
  assert.ok(voiceErrorHtml.includes('hi0-spirit-bootstrap-ring'));
  assert.ok(voiceErrorHtml.includes('62%'));

  // 4. Normal voice-enabled bootstrap keeps progress ring hidden while opening greeting plays
  const normalVoiceHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      ...baseProps,
      bootstrapSilent: false,
      geminiKeyConfigured: true,
      liveVoiceStatus: 'speaking',
      bootstrapRuntimePercent: 25,
    }),
  );
  assert.equal(normalVoiceHtml.includes('hi0-spirit-bootstrap-ring'), false);

  // 5. Wiring invariants across Hi0Onboarding, App, SpiritOrbDock, and useLiveDuplexVoice
  const onboardingSrc = readFileSync(resolve(SRC, 'onboarding/Hi0Onboarding.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(SRC, 'App.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');

  // Non-Gemini save and Act 0 skip enter silent Act 1 when runtime is not ready
  const brainSavedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  const skipIdx = onboardingSrc.indexOf('const handleSkipAct0 = useCallback(');
  assert.ok(brainSavedIdx >= 0 && skipIdx > brainSavedIdx);
  assert.ok(
    onboardingSrc
      .slice(brainSavedIdx, skipIdx)
      .includes('onStartVoiceBootstrap({ runtimeReady: false, silent: true })'),
  );
  assert.ok(
    onboardingSrc
      .slice(skipIdx, skipIdx + 360)
      .includes('onStartVoiceBootstrap({ runtimeReady: false, silent: true })'),
  );

  // App derives silentBootstrap from opts.silent or missing Gemini key and passes bootstrapSilent + geminiKeyConfigured
  assert.ok(appSrc.includes('isManagedProviderConfigured('));
  assert.ok(appSrc.includes('bootstrapSilent={voiceBootstrapSilent}'));
  assert.ok(appSrc.includes('geminiKeyConfigured={'));

  // SpiritOrbDock.startBootstrapVoice returns early before liveStartVoice when silent or geminiKeyConfigured === false
  const startBootstrapIdx = dockSrc.indexOf('startBootstrapVoice: (opts?: { silent?: boolean }) => {');
  const launchMissionIdx = dockSrc.indexOf('launchBootstrapMission: (instruction: string', startBootstrapIdx);
  assert.ok(startBootstrapIdx >= 0 && launchMissionIdx > startBootstrapIdx);
  const startBootstrapSlice = dockSrc.slice(startBootstrapIdx, launchMissionIdx);
  assert.ok(startBootstrapSlice.includes('geminiKeyConfiguredRef.current === false'));
  assert.ok(startBootstrapSlice.includes('if (silent) {'));
  assert.ok(startBootstrapSlice.indexOf('return;') < startBootstrapSlice.indexOf('liveStartVoice('));

  // useLiveDuplexVoice preserves gemini_api_key_required on close code 4400
  assert.ok(voiceSrc.includes("ev.code === 4400 ? 'gemini_api_key_required' : 'live_error'"));
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOOTSTRAP_TRY_MISSIONS, DAWN_ABYSS_GREETING_BEAT_MS, DAWN_ABYSS_VOICE_FALLBACK_TIMEOUT_MS, DAWN_REVEAL_DURATION_MS, canStartDirectWake, evaluateAbyssBootstrapPoll, hasCompletedBootstrapFirstTurn, isAct0EngineCheckPending, resolveBootstrapCapsuleSubmitAction, resolveBootstrapEscapeAction, resolveBootstrapVoiceToggleAction, resolveOnboardingExitAction, shouldDismissDockedMissions, shouldPersistOnboardingCompletion, shouldTriggerDawnReveal, shouldUseBootstrapOnReconnect, stripOnboardingQueryParam } from '../src/onboarding/voice-bootstrap-state';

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

test('Single-Voice-Hook and bootstrap runtime invariants hold across LiveVoiceRuntimeBridge, ZeroSpiritOrb, and useLiveDuplexVoice', () => {
  const voiceBridgeSrc = readFileSync(
    resolve(SRC, 'managed-agent/LiveVoiceRuntimeBridge.tsx'),
    'utf8',
  );
  const orbSrc = readFileSync(resolve(SRC, 'managed-agent/ZeroSpiritOrb.tsx'), 'utf8');
  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');

  assert.equal((voiceBridgeSrc.match(/useLiveDuplexVoice\(/g) ?? []).length, 1);

  // Retina renderScale support on ZeroSpiritOrb
  assert.ok(orbSrc.includes('renderScale?: number'));
  assert.ok(orbSrc.includes('Math.round(hostSize * scale * 1.86 * dpr)'));
  assert.ok(orbSrc.includes('syncBackingSizeRef.current?.()'));

  // Deterministic single-command mission launch
  assert.ok(voiceSrc.includes("type: 'bootstrap.launch_mission'"));

  // Mic denial during bootstrap degrades smoothly to output-only WS playback + subtitles
  assert.ok(voiceSrc.includes("sendClientAudioDiag('mic_denied_bootstrap_fallback')"));
  assert.match(
    voiceSrc,
    /activateWebSocketFallback\(\s*'bootstrap_mic_denied',\s*transportModeRef\.current === 'webrtc',?\s*\)/,
  );
  assert.ok(voiceSrc.includes('(!stream && !bootstrapActiveRef.current)'));

  // Bootstrap completion clears bootstrapActiveRef & notifies WS via LiveControlStateReconciler so reconnects never replay greeting
  const reconcilerSrc = readFileSync(
    resolve(SRC, 'managed-agent/live-control-state-reconciler.ts'),
    'utf8',
  );
  assert.ok(voiceSrc.includes('controlReconcilerRef.current?.completeBootstrap('));
  assert.ok(reconcilerSrc.includes("type: 'bootstrap.complete'"));
  assert.ok(voiceSrc.includes('const stillInBootstrap = bootstrapActiveRef.current;'));

  // Speaking-only anti-false-barge-in gate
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

test('Spirit Orb mouse/trackpad clicks activate voice during abyss without enabling drag gestures', async () => {
  const { shouldOrbClickToggleVoice } = await import('../src/managed-agent/spirit-orb-geometry.js');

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
});

test('Inactive-voice bottom capsule submit exits abyss, and mic-denied speaker meter fallback is wired', () => {
  assert.equal(resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: true }), 'live_text_turn');
  assert.equal(
    resolveBootstrapCapsuleSubmitAction({ liveVoiceActive: false }),
    'prompt_and_exit_abyss',
  );

  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');

  // Mic denial during bootstrap starts vocal meter speaker RMS loop and records micDeniedAt
  const micDeniedIdx = voiceSrc.indexOf("sendClientAudioDiag('mic_denied_bootstrap_fallback')");
  assert.ok(micDeniedIdx >= 0);
  const micDeniedSlice = voiceSrc.slice(micDeniedIdx, micDeniedIdx + 420);
  assert.ok(micDeniedSlice.includes('micDeniedAt: Date.now()'));
  assert.ok(micDeniedSlice.includes('ensureVocalMeterStarted()'));
  assert.match(
    micDeniedSlice,
    /await activateWebSocketFallback\(\s*'bootstrap_mic_denied',\s*transportModeRef\.current === 'webrtc',?\s*\)/,
  );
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

  const voiceSrc = readFileSync(resolve(SRC, 'managed-agent/useLiveDuplexVoice.ts'), 'utf8');
  assert.ok(voiceSrc.includes('userTranscript?: string'));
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

  // 4. Onboarding completion persistence guard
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
});



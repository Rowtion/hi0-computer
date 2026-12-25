import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BOOTSTRAP_TRY_MISSIONS,
  DAWN_POST_FIRST_TURN_SILENCE_MS,
  DAWN_REVEAL_DURATION_MS,
  hasCompletedBootstrapFirstTurn,
  resolveBootstrapCapsuleSubmitAction,
  shouldTriggerDawnReveal,
  stripOnboardingQueryParam,
} from '../src/onboarding/voice-bootstrap-state';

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

  // Drag pointer handlers remain disabled during abyss/revealing while onClick passes allowPointerClick
  assert.ok(dockSrc.includes('onPointerDown={isAbyssOrRevealing ? undefined : handleOrbPointerDown}'));
  assert.ok(dockSrc.includes('onPointerMove={isAbyssOrRevealing ? undefined : handleOrbPointerMove}'));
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

  // Combined with runtimeReady + engagement or post-turn silence, dawn reveal runs cleanly
  assert.equal(
    shouldTriggerDawnReveal({
      phase: 'abyss',
      runtimeReady: true,
      firstTurnCompleted,
      userInteractionCount: 0,
      identitySaved: false,
      dawnApplied: false,
      silenceAfterFirstTurnElapsed: true,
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
  const submitIdx = dockSrc.indexOf('const handleBootstrapCapsuleSubmit =');
  assert.ok(submitIdx >= 0);
  const submitSlice = dockSrc.slice(submitIdx, submitIdx + 480);
  assert.ok(submitSlice.includes('resolveBootstrapCapsuleSubmitAction'));
  assert.ok(submitSlice.includes('onSendPrompt(clean, \'prompt\')'));
  assert.ok(submitSlice.includes('onCompleteVoiceBootstrap?.()'));

  // Visible Continue to desktop control during abyss + Retry Voice and Continue to desktop in non-API-key voice error alert
  assert.ok(dockSrc.includes('className="hi0-spirit-bootstrap-exit"'));
  const alertIdx = dockSrc.indexOf('className="hi0-spirit-dock__voice-alert"');
  assert.ok(alertIdx >= 0);
  const alertSlice = dockSrc.slice(alertIdx, alertIdx + 1800);
  assert.ok(alertSlice.includes("t('managed.voice.retry')"));
  assert.ok(alertSlice.includes("t('onboarding.voice.continueToDesktop')"));

  // Mic denial during bootstrap starts tickMeter speaker RMS loop and records micDeniedAt to focus bottom capsule
  const micDeniedIdx = voiceSrc.indexOf("sendClientAudioDiag('mic_denied_bootstrap_fallback')");
  assert.ok(micDeniedIdx >= 0);
  const micDeniedSlice = voiceSrc.slice(micDeniedIdx, micDeniedIdx + 420);
  assert.ok(micDeniedSlice.includes('micDeniedAt: Date.now()'));
  assert.ok(micDeniedSlice.includes("await activateWebSocketFallback('bootstrap_mic_denied', useWebRtcPrimary)"));
  assert.ok(micDeniedSlice.includes('startMeterLoop()'));
  assert.ok(dockSrc.includes('liveVoice.bootstrapSignal.micDeniedAt !== null'));
});

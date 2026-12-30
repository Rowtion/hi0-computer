import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  executeOnboardingExit,
  type OnboardingVoiceBootstrapOpts,
} from '../src/onboarding/exit-coordinator';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONBOARDING_SRC_PATH = resolve(__dirname, '../src/onboarding/Hi0Onboarding.tsx');
const APP_SRC_PATH = resolve(__dirname, '../src/App.tsx');

function createHarness(overrides?: {
  reconfigureMode?: boolean;
  directWakeAllowed?: boolean;
  isReady?: boolean;
  spaceInitialized?: boolean;
  ensureSpaceResult?: boolean | (() => Promise<boolean>);
  hasVoiceBootstrap?: boolean;
  voiceBootstrapAccept?: boolean;
  hasVoiceSession?: boolean;
  stillOpen?: boolean;
}) {
  const events: string[] = [];
  let spaceInitialized = overrides?.spaceInitialized ?? false;
  let exitInFlight = false;
  let exiting = false;
  let wakingToAbyss = false;
  let stillOpen = overrides?.stillOpen ?? true;
  let scheduledComplete: (() => void) | null = null;
  let ensureCalls = 0;
  let wakeCalls: OnboardingVoiceBootstrapOpts[] = [];
  let cancelPrepCalls = 0;
  let completeCalls = 0;
  let voiceSessionCalls = 0;

  const run = (opts?: {
    preferAbyssWhenReady?: boolean;
    silent?: boolean;
    skipLiveVoice?: boolean;
    cancelVoicePrepOnFailure?: boolean;
    useVoiceSessionOnComplete?: boolean;
    beforeSpaceInit?: () => Promise<boolean> | boolean;
  }) =>
    executeOnboardingExit({
      reconfigureMode: overrides?.reconfigureMode ?? false,
      directWakeAllowed: overrides?.directWakeAllowed ?? true,
      isReady: overrides?.isReady ?? false,
      isSpaceInitialized: () => spaceInitialized,
      ensureSpaceInitialized: async () => {
        ensureCalls += 1;
        events.push('ensureSpace');
        const res =
          typeof overrides?.ensureSpaceResult === 'function'
            ? await overrides.ensureSpaceResult()
            : (overrides?.ensureSpaceResult ?? true);
        if (res) {
          spaceInitialized = true;
        }
        return res;
      },
      isExitBlocked: () => exiting || wakingToAbyss,
      isExitInFlight: () => exitInFlight,
      setExitInFlight: (next) => {
        exitInFlight = next;
      },
      isStillOpen: () => stillOpen,
      beforeSpaceInit: opts?.beforeSpaceInit,
      preferAbyssWhenReady: opts?.preferAbyssWhenReady,
      silent: opts?.silent,
      skipLiveVoice: opts?.skipLiveVoice,
      cancelVoicePrepOnFailure: opts?.cancelVoicePrepOnFailure,
      useVoiceSessionOnComplete: opts?.useVoiceSessionOnComplete,
      onStartVoiceBootstrap:
        overrides?.hasVoiceBootstrap === false
          ? undefined
          : (wakeOpts) => {
              wakeCalls.push(wakeOpts);
              events.push('startVoiceBootstrap');
              return overrides?.voiceBootstrapAccept ?? true;
            },
      onCancelVoiceBootstrapPrep: () => {
        cancelPrepCalls += 1;
        events.push('cancelPrep');
      },
      onWaking: () => {
        wakingToAbyss = true;
        events.push('waking');
      },
      onWakeRejected: () => {
        wakingToAbyss = false;
        events.push('wakeRejected');
      },
      onExiting: () => {
        exiting = true;
        events.push('exiting');
      },
      onScheduleComplete: (cb) => {
        events.push('scheduleComplete');
        scheduledComplete = cb;
      },
      onStartVoiceSession:
        overrides?.hasVoiceSession === false
          ? undefined
          : () => {
              voiceSessionCalls += 1;
              events.push('startVoiceSession');
            },
      onComplete: () => {
        completeCalls += 1;
        events.push('complete');
      },
    });

  return {
    run,
    events,
    get state() {
      return {
        spaceInitialized,
        exitInFlight,
        exiting,
        wakingToAbyss,
        ensureCalls,
        wakeCalls,
        cancelPrepCalls,
        completeCalls,
        voiceSessionCalls,
      };
    },
    setStillOpen(next: boolean) {
      stillOpen = next;
    },
    flushScheduledComplete() {
      const cb = scheduledComplete;
      scheduledComplete = null;
      cb?.();
    },
  };
}

test('executeOnboardingExit awaits ensureSpaceInitialized before waking Act 1 or completing desktop on wizard exits', async () => {
  // 1. Unready runtime -> awaits space init -> wakes Act 1 abyss (silent, skipLiveVoice)
  const abyssHarness = createHarness({
    isReady: false,
    spaceInitialized: false,
    ensureSpaceResult: true,
  });
  const abyssOk = await abyssHarness.run({ silent: true, skipLiveVoice: true });
  assert.equal(abyssOk, true);
  assert.deepEqual(abyssHarness.events, ['ensureSpace', 'startVoiceBootstrap', 'waking']);
  assert.deepEqual(abyssHarness.state.wakeCalls, [
    { runtimeReady: false, silent: true, skipLiveVoice: true },
  ]);
  assert.equal(abyssHarness.state.wakingToAbyss, true);
  assert.equal(abyssHarness.state.exiting, false);

  // 2. Ready runtime -> awaits space init -> schedules onComplete
  const desktopHarness = createHarness({
    isReady: true,
    spaceInitialized: false,
    ensureSpaceResult: true,
  });
  const desktopOk = await desktopHarness.run({ silent: true, skipLiveVoice: true });
  assert.equal(desktopOk, true);
  assert.deepEqual(desktopHarness.events, ['ensureSpace', 'exiting', 'scheduleComplete']);
  assert.equal(desktopHarness.state.exiting, true);
  assert.equal(desktopHarness.state.wakingToAbyss, false);
  desktopHarness.flushScheduledComplete();
  assert.equal(desktopHarness.state.completeCalls, 1);
});

test('executeOnboardingExit keeps overlay interactive, cancels voice prep, and allows retry when ensureSpaceInitialized fails', async () => {
  let attempt = 0;
  const harness = createHarness({
    isReady: false,
    spaceInitialized: false,
    ensureSpaceResult: async () => {
      attempt += 1;
      return attempt >= 2;
    },
  });

  // First attempt fails space init
  const firstOk = await harness.run({
    silent: true,
    skipLiveVoice: true,
    cancelVoicePrepOnFailure: true,
  });
  assert.equal(firstOk, false);
  assert.deepEqual(harness.events, ['ensureSpace', 'cancelPrep']);
  assert.equal(harness.state.wakingToAbyss, false);
  assert.equal(harness.state.exiting, false);
  assert.equal(harness.state.exitInFlight, false);
  assert.equal(harness.state.wakeCalls.length, 0);

  // Second attempt succeeds after user retries or changes workspace dir
  const secondOk = await harness.run({
    silent: true,
    skipLiveVoice: true,
    cancelVoicePrepOnFailure: true,
  });
  assert.equal(secondOk, true);
  assert.equal(harness.state.ensureCalls, 2);
  assert.equal(harness.state.wakingToAbyss, true);
  assert.equal(harness.state.wakeCalls.length, 1);
});

test('executeOnboardingExit ignores duplicate clicks while ensureSpaceInitialized is in flight', async () => {
  let resolveSpace!: (ok: boolean) => void;
  const harness = createHarness({
    isReady: true,
    spaceInitialized: false,
    ensureSpaceResult: () =>
      new Promise<boolean>((resolve) => {
        resolveSpace = resolve;
      }),
  });

  const p1 = harness.run({ silent: true, skipLiveVoice: true });
  const p2 = harness.run({ silent: true, skipLiveVoice: true });

  assert.equal(await p2, false, 'Second concurrent click must be ignored');
  assert.equal(harness.state.ensureCalls, 1, 'Only one ensureSpaceInitialized call may fire');

  resolveSpace(true);
  assert.equal(await p1, true);
  assert.equal(harness.state.ensureCalls, 1);
  harness.flushScheduledComplete();
  assert.equal(harness.state.completeCalls, 1);
});

test('executeOnboardingExit skips ensureSpaceInitialized in reconfigureMode and preserves completion behavior', async () => {
  const harness = createHarness({
    reconfigureMode: true,
    directWakeAllowed: false,
    isReady: false,
    spaceInitialized: false,
  });

  const ok = await harness.run({ silent: true, skipLiveVoice: true });
  assert.equal(ok, true);
  assert.equal(harness.state.ensureCalls, 0);
  assert.equal(harness.state.exiting, true);
  assert.equal(harness.state.wakingToAbyss, false);
  harness.flushScheduledComplete();
  assert.equal(harness.state.completeCalls, 1);
});

test('executeOnboardingExit runs byok-voice mic permission check before space init and aborts cleanly on denial', async () => {
  const deniedHarness = createHarness({
    isReady: true,
    spaceInitialized: false,
  });
  const deniedOk = await deniedHarness.run({
    silent: false,
    skipLiveVoice: false,
    useVoiceSessionOnComplete: true,
    beforeSpaceInit: async () => {
      deniedHarness.events.push('micCheck');
      return false;
    },
  });
  assert.equal(deniedOk, false);
  assert.deepEqual(deniedHarness.events, ['micCheck']);
  assert.equal(deniedHarness.state.ensureCalls, 0);
  assert.equal(deniedHarness.state.exitInFlight, false);

  const grantedHarness = createHarness({
    isReady: true,
    spaceInitialized: false,
    hasVoiceSession: true,
  });
  const grantedOk = await grantedHarness.run({
    silent: false,
    skipLiveVoice: false,
    useVoiceSessionOnComplete: true,
    beforeSpaceInit: async () => {
      grantedHarness.events.push('micCheck');
      return true;
    },
  });
  assert.equal(grantedOk, true);
  assert.deepEqual(grantedHarness.events, [
    'micCheck',
    'ensureSpace',
    'exiting',
    'scheduleComplete',
  ]);
  grantedHarness.flushScheduledComplete();
  assert.equal(grantedHarness.state.voiceSessionCalls, 1);
  assert.equal(grantedHarness.state.completeCalls, 0);
});

test('executeOnboardingExit recovers cleanly when App.tsx rejects handleStartVoiceBootstrap (returns false)', async () => {
  const harness = createHarness({
    isReady: false,
    spaceInitialized: true,
    voiceBootstrapAccept: false,
  });

  const ok = await harness.run({
    preferAbyssWhenReady: true,
    silent: false,
    cancelVoicePrepOnFailure: true,
  });
  assert.equal(ok, false);
  assert.deepEqual(harness.events, ['startVoiceBootstrap', 'wakeRejected', 'cancelPrep']);
  assert.equal(harness.state.wakingToAbyss, false);
  assert.equal(harness.state.exiting, false);
  assert.equal(harness.state.exitInFlight, false);
});

test('executeOnboardingExit invokes onStartVoiceBootstrap synchronously when space is already initialized', () => {
  const harness = createHarness({
    isReady: true,
    spaceInitialized: true,
  });

  void harness.run({ preferAbyssWhenReady: true, silent: false });

  // Synchronously executed before any microtask tick
  assert.deepEqual(harness.events, ['startVoiceBootstrap', 'waking']);
  assert.deepEqual(harness.state.wakeCalls, [{ runtimeReady: true, silent: false }]);
  assert.equal(harness.state.ensureCalls, 0);
});

test('Hi0Onboarding routes all wizard and Act 0 exits through runCoordinatedExit and App.tsx enforces space-init guards', () => {
  const onboardingSrc = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const appSrc = readFileSync(APP_SRC_PATH, 'utf8');

  // 1. Shared coordinator wired to executeOnboardingExit + ensureSpaceInitialized + wake rejection recovery
  const coordIdx = onboardingSrc.indexOf('const runCoordinatedExit = useCallback(');
  const enterIdx = onboardingSrc.indexOf('const handleEnterDesktop = useCallback(', coordIdx);
  assert.ok(coordIdx >= 0 && enterIdx > coordIdx);
  const coordBody = onboardingSrc.slice(coordIdx, enterIdx);
  assert.ok(coordBody.includes('executeOnboardingExit('));
  assert.ok(coordBody.includes('ensureSpaceInitialized'));
  assert.ok(coordBody.includes('exitInFlightRef.current'));
  assert.ok(coordBody.includes('onWakeRejected: () => setWakingToAbyss(false)'));

  // 2. All wizard exit handlers route through runCoordinatedExit
  const toggleIdx = onboardingSrc.indexOf('const toggleClientSelection = useCallback(', enterIdx);
  assert.ok(toggleIdx > enterIdx);
  assert.ok(onboardingSrc.slice(enterIdx, toggleIdx).includes('runCoordinatedExit('));

  const startVoiceIdx = onboardingSrc.indexOf('const handleStartVoiceFromOnboarding = useCallback(');
  const extAgentIdx = onboardingSrc.indexOf('const handleUseExternalAgentEnter = useCallback(', startVoiceIdx);
  assert.ok(startVoiceIdx >= 0 && extAgentIdx > startVoiceIdx);
  const startVoiceBody = onboardingSrc.slice(startVoiceIdx, extAgentIdx);
  assert.ok(startVoiceBody.includes('runCoordinatedExit('));
  assert.ok(startVoiceBody.includes('beforeSpaceInit:'));
  assert.ok(startVoiceBody.includes('startMicCheck()'));

  const openHandoffIdx = onboardingSrc.indexOf('const handleOpenHandoffClient = useCallback(', extAgentIdx);
  assert.ok(openHandoffIdx > extAgentIdx);
  const extAgentBody = onboardingSrc.slice(extAgentIdx, openHandoffIdx);
  assert.ok(extAgentBody.includes('exitInFlightRef.current'));
  assert.ok(extAgentBody.includes('handleEnterDesktop();'));

  // 3. All four Act 0 exit paths route through runCoordinatedExit
  const brainSavedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  const skipAct0Idx = onboardingSrc.indexOf('const handleSkipAct0 = useCallback(', brainSavedIdx);
  const verifyIdx = onboardingSrc.indexOf('const handleVerifyGeminiKeyAndWake = useCallback(', skipAct0Idx);
  const directWakeIdx = onboardingSrc.indexOf('const handleDirectWakeClick = useCallback(', verifyIdx);
  const saveVoiceIdx = onboardingSrc.indexOf('const handleSaveVoiceAndEnter = useCallback(', directWakeIdx);
  assert.ok(
    brainSavedIdx >= 0 &&
      skipAct0Idx > brainSavedIdx &&
      verifyIdx > skipAct0Idx &&
      directWakeIdx > verifyIdx &&
      saveVoiceIdx > directWakeIdx,
  );
  assert.ok(onboardingSrc.slice(brainSavedIdx, skipAct0Idx).includes('runCoordinatedExit('));
  assert.ok(onboardingSrc.slice(skipAct0Idx, verifyIdx).includes('runCoordinatedExit('));
  assert.ok(onboardingSrc.slice(verifyIdx, directWakeIdx).includes('runCoordinatedExit('));
  assert.ok(onboardingSrc.slice(directWakeIdx, saveVoiceIdx).includes('runCoordinatedExit('));

  // 4. App.tsx returns boolean from handleStartVoiceBootstrap and guards onComplete + onStartVoiceSession
  const appWakeIdx = appSrc.indexOf('const handleStartVoiceBootstrap = useCallback(');
  const appReplayIdx = appSrc.indexOf('const handleReplayVoiceBootstrap = useCallback(', appWakeIdx);
  assert.ok(appWakeIdx >= 0 && appReplayIdx > appWakeIdx);
  const appWakeBody = appSrc.slice(appWakeIdx, appReplayIdx);
  assert.ok(appWakeBody.includes('if (!spaceInitializedRef.current) return false;'));
  assert.ok(appWakeBody.includes('return true;'));

  const completeExitIdx = appSrc.indexOf('const completeOnboardingExit = useCallback(() => {');
  const completeExitEnd = appSrc.indexOf('const handleReplayVoiceBootstrap = useCallback(', completeExitIdx);
  assert.ok(completeExitIdx >= 0 && completeExitEnd > completeExitIdx);
  const completeExitBody = appSrc.slice(completeExitIdx, completeExitEnd);
  assert.ok(
    completeExitBody.includes('if (!onboardingStepReq.reconfigure && !spaceInitializedRef.current)'),
  );
  assert.ok(completeExitBody.includes('setOnboardingDefaultDir(null);'));
  assert.ok(appSrc.includes('onComplete={completeOnboardingExit}'));

  const onVoiceSessIdx = appSrc.indexOf('onStartVoiceSession={() => {');
  const onCloseIdx = appSrc.indexOf('onClose={() => {', onVoiceSessIdx);
  assert.ok(onVoiceSessIdx >= 0 && onCloseIdx > onVoiceSessIdx);
  const onVoiceSessBody = appSrc.slice(onVoiceSessIdx, onCloseIdx);
  assert.ok(onVoiceSessBody.includes('if (!completeOnboardingExit()) return;'));

  // 5. wsError renders in footer alert and is announced assertively on every step
  assert.ok(onboardingSrc.includes("announce(wsError, { politeness: 'assertive' })"));
  assert.ok(onboardingSrc.includes('<div className="hi0-os-ob__ws-err" role="alert">'));
});

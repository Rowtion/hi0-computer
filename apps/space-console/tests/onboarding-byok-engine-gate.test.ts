import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  canStartDirectWake,
  isAct0EngineCheckPending,
  resolveAct0PendingWakeAction,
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

test('OnboardingByokBrainForm disables submit and renders engine-checking status when pending', async () => {
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { OnboardingByokBrainForm } = await import(
    '../src/onboarding/OnboardingByokBrainForm.js'
  );

  // Pending engine check: status row visible and submit button disabled
  const pendingHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: true,
        onSavedBrain: () => undefined,
        engineCheckPending: true,
        submitDisabled: true,
      }),
    ),
  );
  assert.match(
    pendingHtml,
    /class="hi0-os-ob__wake-checking"[^>]*data-status="engine-checking"/,
    'expected engine-checking status row when engineCheckPending is true',
  );
  assert.match(
    pendingHtml,
    /<button[^>]*type="submit"[^>]*disabled=""[^>]*data-action="save-onboarding-brain"/,
    'expected primary submit button to be disabled when submitDisabled is true',
  );

  // Ready / post-engine default: no status row and submit button enabled
  const readyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: true,
        onSavedBrain: () => undefined,
      }),
    ),
  );
  assert.equal(
    readyHtml.includes('data-status="engine-checking"'),
    false,
    'expected no engine-checking status row when engineCheckPending is omitted',
  );
  const submitBtnMatch = readyHtml.match(
    /<button[^>]*data-action="save-onboarding-brain"[^>]*>/,
  );
  assert.ok(submitBtnMatch, 'expected primary submit button to render');
  assert.equal(
    submitBtnMatch[0].includes('disabled'),
    false,
    'expected primary submit button to be enabled when submitDisabled is omitted',
  );
});

test('resolveAct0PendingWakeAction waits while engine check is pending and auto-advances once directWakeAllowed becomes true', () => {
  const checkingBootstrap = { phase: 'checking', ready: false };
  const startingBootstrap = { phase: 'starting_vm', ready: false };
  const readyBootstrap = { phase: 'ready', ready: true };

  // While engine check is pending, directWakeAllowed is false and pending post-save wake waits
  assert.equal(
    isAct0EngineCheckPending({
      reconfigureMode: false,
      isReady: false,
      bootstrap: checkingBootstrap,
    }),
    true,
  );
  const allowedDuringCheck = canStartDirectWake({
    reconfigureMode: false,
    exiting: false,
    isReady: false,
    isNeedEngine: false,
    isError: false,
    bootstrap: checkingBootstrap,
  });
  assert.equal(allowedDuringCheck, false);
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: allowedDuringCheck,
      isReady: false,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
    }),
    'wait',
  );

  // Once engine check resolves to starting_vm, directWakeAllowed becomes true -> auto-wake into abyss
  const allowedWhenStarting = canStartDirectWake({
    reconfigureMode: false,
    exiting: false,
    isReady: false,
    isNeedEngine: false,
    isError: false,
    bootstrap: startingBootstrap,
  });
  assert.equal(allowedWhenStarting, true);
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: allowedWhenStarting,
      isReady: false,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
    }),
    'wake_abyss',
  );

  // If runtime is already ready (or no voice bootstrap), auto-transition enters desktop directly
  const allowedWhenReady = canStartDirectWake({
    reconfigureMode: false,
    exiting: false,
    isReady: true,
    isNeedEngine: false,
    isError: false,
    bootstrap: readyBootstrap,
  });
  assert.equal(allowedWhenReady, true);
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: allowedWhenReady,
      isReady: true,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
    }),
    'enter_desktop',
  );
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: allowedWhenStarting,
      isReady: false,
      hasVoiceBootstrap: false,
      inEngineRecovery: false,
    }),
    'enter_desktop',
  );
});

test('resolveAct0PendingWakeAction clears pending flag on modal close or engine recovery', () => {
  // Modal closes while wake is pending -> clear flag so reopening later never auto-advances
  assert.equal(
    resolveAct0PendingWakeAction({
      open: false,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: true,
      isReady: false,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
    }),
    'clear',
  );

  // Failed engine check / recovery mode -> clear pending flag
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: false,
      isReady: false,
      hasVoiceBootstrap: true,
      inEngineRecovery: true,
    }),
    'clear',
  );

  // Already waking to abyss -> clear pending flag to avoid duplicate transition
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: true,
      reconfigureMode: false,
      directWakeAllowed: true,
      isReady: false,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
      wakingToAbyss: true,
    }),
    'clear',
  );

  // No pending save -> noop
  assert.equal(
    resolveAct0PendingWakeAction({
      open: true,
      pendingWakeAfterSave: false,
      reconfigureMode: false,
      directWakeAllowed: true,
      isReady: true,
      hasVoiceBootstrap: true,
      inEngineRecovery: false,
    }),
    'noop',
  );
});

test('Hi0Onboarding and OnboardingByokBrainForm wire Act 0 engine-check gating and latest wake ref cleanly', () => {
  const formSrc = readFileSync(
    resolve(SRC, 'onboarding/OnboardingByokBrainForm.tsx'),
    'utf8',
  );
  const onboardingSrc = readFileSync(
    resolve(SRC, 'onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );

  // handleVerifyAndContinue guards against keyboard/Enter submit while submitDisabled is true
  const verifyIdx = formSrc.indexOf('const handleVerifyAndContinue = useCallback(');
  assert.ok(verifyIdx >= 0, 'handleVerifyAndContinue must exist');
  assert.ok(
    formSrc.slice(verifyIdx, verifyIdx + 120).includes('if (saving || submitDisabled) return;'),
    'handleVerifyAndContinue must guard on submitDisabled',
  );

  // Act 0 callsite passes engineCheckPending and submitDisabled
  const act0Idx = onboardingSrc.indexOf('active={open && showAct0KeyGate && setupStep === \'login\'}');
  assert.ok(act0Idx >= 0, 'Act 0 OnboardingByokBrainForm callsite must exist');
  const act0EndIdx = onboardingSrc.indexOf('renderGeminiPanel=', act0Idx);
  assert.ok(act0EndIdx > act0Idx, 'renderGeminiPanel must follow Act 0 props');
  const act0Slice = onboardingSrc.slice(act0Idx, act0EndIdx);
  assert.ok(
    act0Slice.includes('engineCheckPending={engineCheckPending}'),
    'Act 0 OnboardingByokBrainForm must receive engineCheckPending',
  );
  assert.ok(
    act0Slice.includes('submitDisabled={exiting || (!reconfigureMode && !directWakeAllowed)}'),
    'Act 0 OnboardingByokBrainForm must receive submitDisabled aligned with Gemini panel',
  );

  // Post-engine wizard callsite remains ungated
  const wizardIdx = onboardingSrc.indexOf("active={open && isReady && setupStep === 'byok-brain'}");
  assert.ok(wizardIdx >= 0, 'post-engine wizard OnboardingByokBrainForm callsite must exist');
  const wizardSlice = onboardingSrc.slice(wizardIdx, wizardIdx + 160);
  assert.equal(wizardSlice.includes('engineCheckPending'), false);
  assert.equal(wizardSlice.includes('submitDisabled'), false);

  // handleAct0BrainSaved reads latest directWakeAllowedRef.current and queues pending wake when still false
  const savedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  assert.ok(savedIdx >= 0, 'handleAct0BrainSaved must exist');
  const savedEndIdx = onboardingSrc.indexOf('const handleSkipAct0 = useCallback(', savedIdx);
  assert.ok(savedEndIdx > savedIdx);
  const savedSlice = onboardingSrc.slice(savedIdx, savedEndIdx);
  assert.ok(
    savedSlice.includes('!directWakeAllowedRef.current'),
    'handleAct0BrainSaved must read latest directWakeAllowedRef.current after awaiting refresh',
  );
  assert.ok(
    savedSlice.includes('setPendingAct0WakeAfterSave(true)'),
    'handleAct0BrainSaved must queue pending wake when directWakeAllowedRef.current is still false',
  );
  assert.ok(
    savedSlice.includes('resolveAct0PendingWakeAction('),
    'Hi0Onboarding must resolve pending post-save wake transitions in an effect',
  );
});

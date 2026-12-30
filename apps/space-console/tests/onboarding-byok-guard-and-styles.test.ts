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
  resolveAct0PendingBrainWakeAction,
} from '../src/onboarding/voice-bootstrap-state';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('resolveAct0PendingBrainWakeAction waits during engine check, resumes when directWakeAllowed flips true, and clears on close/back/recovery/error', () => {
  const base = {
    hasPendingWake: true,
    open: true,
    reconfigureMode: false,
    setupStep: 'byok-brain',
    exiting: false,
    wakingToAbyss: false,
    isReady: false,
    isNeedEngine: false,
    isError: false,
    bootstrap: { phase: 'checking', ready: false, needsReboot: false },
    wslNeedsReboot: false,
    directWakeAllowed: false,
    hasVoiceBootstrapHandler: true,
  };

  // No pending wake -> none
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, hasPendingWake: false }), 'none');

  // Engine check still pending -> wait
  assert.equal(
    isAct0EngineCheckPending({
      reconfigureMode: false,
      isReady: false,
      bootstrap: base.bootstrap,
    }),
    true,
  );
  assert.equal(
    canStartDirectWake({
      reconfigureMode: false,
      exiting: false,
      isReady: false,
      isNeedEngine: false,
      isError: false,
      bootstrap: base.bootstrap,
      wslNeedsReboot: false,
    }),
    false,
  );
  assert.equal(resolveAct0PendingBrainWakeAction(base), 'wait');

  // Engine check finishes -> directWakeAllowed flips true -> wake_abyss when not ready
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      bootstrap: { phase: 'starting_vm', ready: false, needsReboot: false },
      directWakeAllowed: true,
    }),
    'wake_abyss',
  );

  // Ready runtime (or no voice bootstrap handler) -> enter_desktop
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      isReady: true,
      bootstrap: { phase: 'ready', ready: true, needsReboot: false },
      directWakeAllowed: true,
    }),
    'enter_desktop',
  );
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      bootstrap: { phase: 'starting_vm', ready: false, needsReboot: false },
      directWakeAllowed: true,
      hasVoiceBootstrapHandler: false,
    }),
    'enter_desktop',
  );

  // Edge cases that must clear stale pending wake
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, open: false }), 'clear');
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, setupStep: 'choose' }), 'clear');
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, reconfigureMode: true }), 'clear');
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      bootstrap: { phase: 'need_container_cli', ready: false, needsReboot: false },
    }),
    'clear',
  );
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      bootstrap: { phase: 'error', ready: false, needsReboot: false },
    }),
    'clear',
  );
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, isNeedEngine: true }), 'clear');
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, isError: true }), 'clear');
  assert.equal(resolveAct0PendingBrainWakeAction({ ...base, wslNeedsReboot: true }), 'clear');
  assert.equal(
    resolveAct0PendingBrainWakeAction({
      ...base,
      bootstrap: { phase: 'checking', ready: false, needsReboot: true },
    }),
    'clear',
  );
});

test('OnboardingByokBrainForm disables submit and shows engine-checking indicator when guarded', async () => {
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { OnboardingByokBrainForm } = await import('../src/onboarding/OnboardingByokBrainForm.js');

  const guardedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: false,
        submitDisabled: true,
        engineCheckPending: true,
        onSavedBrain: () => undefined,
      }),
    ),
  );

  assert.match(
    guardedHtml,
    /<button[^>]*disabled=""[^>]*data-action="save-onboarding-brain"/,
    'submit button must be disabled when submitDisabled is true',
  );
  assert.match(
    guardedHtml,
    /class="hi0-os-ob__wake-checking"[^>]*data-status="engine-checking"[^>]*role="status"/,
    'engine-checking status indicator must render when engineCheckPending is true',
  );

  const readyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: false,
        submitDisabled: false,
        engineCheckPending: false,
        onSavedBrain: () => undefined,
      }),
    ),
  );

  assert.doesNotMatch(
    readyHtml,
    /data-status="engine-checking"/,
    'engine-checking indicator must not render when engineCheckPending is false',
  );
  assert.doesNotMatch(
    readyHtml,
    /<button[^>]*disabled=""[^>]*data-action="save-onboarding-brain"/,
    'submit button must be enabled when submitDisabled is false',
  );

  // Verify handleVerifyAndContinue guards on submitDisabled
  const formSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/OnboardingByokBrainForm.tsx'),
    'utf8',
  );
  assert.match(
    formSrc,
    /if\s*\(\s*saving\s*\|\|\s*submitDisabled\s*\)\s*return;/,
    'handleVerifyAndContinue must return early when submitDisabled is true',
  );
});

test('OnboardingModelSystemStep renders a form with type=submit finish CTA and type=button secondary controls', async () => {
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { OnboardingModelSystemStep } = await import(
    '../src/onboarding/OnboardingModelSystemStep.js'
  );

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingModelSystemStep, {
        active: false,
        savedBrain: {
          providerId: 'openai',
          providerLabel: 'OpenAI',
          model: 'gpt-5',
          includesLiveVoice: false,
          supportsFullGoogleStack: false,
        },
        geminiVoiceConfigured: false,
        onFinish: () => undefined,
      }),
    ),
  );

  assert.match(
    html,
    /^<form class="hi0-os-ob__msys">/,
    'OnboardingModelSystemStep root must be a <form class="hi0-os-ob__msys">',
  );
  assert.match(
    html,
    /<button type="submit" class="hi0-os-ob__email-submit" data-action="finish-model-system">/,
    'finish-model-system CTA must be a native submit button',
  );

  // Every other <button> rendered inside the form must explicitly be type="button"
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  assert.ok(buttons.length >= 2, 'expected finish button plus secondary controls inside form');
  for (const tag of buttons) {
    if (tag.includes('data-action="finish-model-system"')) {
      assert.match(tag, /\btype="submit"/);
    } else {
      assert.match(
        tag,
        /\btype="button"/,
        `secondary button inside OnboardingModelSystemStep form must have type="button": ${tag}`,
      );
    }
  }

  // Verify form onSubmit calls preventDefault() and handleFinish(), and finish button has no redundant onClick
  const stepSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/OnboardingModelSystemStep.tsx'),
    'utf8',
  );
  assert.match(
    stepSrc,
    /<form\s+className="hi0-os-ob__msys"\s+onSubmit=\{\(ev\)\s*=>\s*\{\s*ev\.preventDefault\(\);\s*void handleFinish\(\);\s*\}\}/,
  );
  const finishBtnIdx = stepSrc.indexOf('data-action="finish-model-system"');
  assert.ok(finishBtnIdx >= 0);
  const finishBtnSnippet = stepSrc.slice(Math.max(0, finishBtnIdx - 140), finishBtnIdx + 120);
  assert.match(finishBtnSnippet, /type="submit"/);
  assert.doesNotMatch(finishBtnSnippet, /onClick=/);

  // Verify ModelPickerCombobox fetch-models button also has explicit type="button"
  const pickerSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ModelPickerCombobox.tsx'),
    'utf8',
  );
  const fetchBtnIdx = pickerSrc.indexOf('data-action="fetch-models"');
  assert.ok(fetchBtnIdx >= 0);
  const fetchBtnSnippet = pickerSrc.slice(Math.max(0, fetchBtnIdx - 140), fetchBtnIdx + 40);
  assert.match(fetchBtnSnippet, /type="button"/);
});

test('Hi0Onboarding always emits data-step before isReady, applies data-connect-mode to pre-ready wizard steps, and wires BYOK guard props', async () => {
  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );

  // Unconditional data-step
  assert.match(onboardingSrc, /data-step=\{setupStep\}/);
  assert.doesNotMatch(onboardingSrc, /data-step=\{isReady \? setupStep : undefined\}/);

  // data-connect-mode applies to pre-ready wizard steps when engine recovery / error views are inactive
  assert.match(
    onboardingSrc,
    /const isEngineRecoveryOrErrorView = !reconfigureMode && \(needsEngineRecovery \|\| isError\);/,
  );
  assert.match(
    onboardingSrc,
    /data-connect-mode=\{isReady \|\| showAct0KeyGate \|\| !isEngineRecoveryOrErrorView \|\| undefined\}/,
  );

  // OnboardingByokBrainForm receives submitDisabled and engineCheckPending
  assert.match(
    onboardingSrc,
    /<OnboardingByokBrainForm[\s\S]*?submitDisabled=\{!reconfigureMode && !isReady && !directWakeAllowed\}[\s\S]*?engineCheckPending=\{!reconfigureMode && !isReady && engineCheckPending\}/,
  );

  // Pending wake state is tracked and resumed via resolveAct0PendingBrainWakeAction
  assert.match(onboardingSrc, /setPendingAct0BrainWake\(summary\)/);
  assert.match(onboardingSrc, /resolveAct0PendingBrainWakeAction\(/);
});

test('onboarding.css handoff open button uses themed --ob-inline-bg and --ob-ghost-hover tokens', () => {
  const css = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');

  assert.doesNotMatch(
    css,
    /--hi0-surface-elevated/,
    'onboarding.css must not reference undefined --hi0-surface-elevated token',
  );
  assert.doesNotMatch(
    css,
    /--hi0-surface-hover/,
    'onboarding.css must not reference undefined --hi0-surface-hover token',
  );

  const btnMatch = css.match(/\.hi0-os-ob__handoff-open-btn\s*\{([^}]*)\}/);
  assert.ok(btnMatch, '.hi0-os-ob__handoff-open-btn rule must exist');
  assert.match(btnMatch[1]!, /background:\s*var\(--ob-inline-bg\);/);

  const hoverMatch = css.match(
    /\.hi0-os-ob__handoff-open-btn:hover:not\(:disabled\)\s*\{([^}]*)\}/,
  );
  assert.ok(hoverMatch, '.hi0-os-ob__handoff-open-btn:hover:not(:disabled) rule must exist');
  assert.match(hoverMatch[1]!, /background:\s*var\(--ob-ghost-hover\);/);

  // Confirm both tokens are defined for light and dark themes
  const inlineBgMatches = css.match(/--ob-inline-bg:/g) ?? [];
  const ghostHoverMatches = css.match(/--ob-ghost-hover:/g) ?? [];
  assert.ok(inlineBgMatches.length >= 2, '--ob-inline-bg must be defined for light and dark themes');
  assert.ok(
    ghostHoverMatches.length >= 2,
    '--ob-ghost-hover must be defined for light and dark themes',
  );
});

test('onboarding.css microphone cards use canonical onboarding theme tokens', () => {
  const css = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');

  assert.doesNotMatch(
    css,
    /--ob-border-subtle/,
    'onboarding.css must not reference undefined --ob-border-subtle token',
  );
  assert.doesNotMatch(
    css,
    /--hi0-danger-border/,
    'onboarding.css must not reference undefined --hi0-danger-border token',
  );
  assert.doesNotMatch(
    css,
    /--hi0-danger-bg/,
    'onboarding.css must not reference undefined --hi0-danger-bg token',
  );

  const micCardMatch = css.match(/\.hi0-os-ob__mic-card\s*\{([^}]*)\}/);
  assert.ok(micCardMatch, '.hi0-os-ob__mic-card rule must exist');
  assert.match(micCardMatch[1]!, /border:\s*1px solid var\(--ob-hairline\);/);

  const micTrackMatch = css.match(/\.hi0-os-ob__mic-meter-track\s*\{([^}]*)\}/);
  assert.ok(micTrackMatch, '.hi0-os-ob__mic-meter-track rule must exist');
  assert.match(micTrackMatch[1]!, /background:\s*var\(--ob-hairline\);/);

  const micDeniedMatch = css.match(/\.hi0-os-ob__mic-denied\s*\{([^}]*)\}/);
  assert.ok(micDeniedMatch, '.hi0-os-ob__mic-denied rule must exist');
  assert.match(
    micDeniedMatch[1]!,
    /border:\s*1px solid color-mix\(in oklab,\s*var\(--ob-danger\)\s*35%,\s*transparent\);/,
  );
  assert.match(micDeniedMatch[1]!, /background:\s*var\(--ob-danger-bg\);/);
});

test('onboarding.css and console.css focus rings use --hi0-focus-ring and cover hidden/stripped controls', () => {
  const onboardingCss = readFileSync(resolve(consoleRoot, 'src/onboarding/onboarding.css'), 'utf8');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');

  // None of the :focus-visible rules in onboarding.css should hardcode --hi0-accent as the primary outline color
  assert.doesNotMatch(
    onboardingCss,
    /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--hi0-accent\b/,
    'onboarding.css :focus-visible rules must use --hi0-focus-ring instead of --hi0-accent',
  );

  // Shell window controls focus ring in console.css must use --hi0-focus-ring
  const winCtrlFocusMatch = consoleCss.match(
    /\.hi0-shell-win-controls__btn:focus-visible\s*\{([^}]*)\}/,
  );
  assert.ok(winCtrlFocusMatch, '.hi0-shell-win-controls__btn:focus-visible rule must exist');
  assert.match(
    winCtrlFocusMatch[1]!,
    /outline:\s*2px solid var\(--hi0-focus-ring,\s*var\(--hi0-accent\)\);/,
  );

  // + More provider select wrapper must render a keyboard focus ring
  const moreWrapFocusMatch = onboardingCss.match(
    /\.hi0-os-ob__more-wrap:focus-within:has\(:focus-visible\)\s*\{([^}]*)\}/,
  );
  assert.ok(
    moreWrapFocusMatch,
    '.hi0-os-ob__more-wrap:focus-within:has(:focus-visible) rule must exist',
  );
  assert.match(moreWrapFocusMatch[1]!, /outline:\s*2px solid var\(--hi0-focus-ring\);/);
  assert.match(moreWrapFocusMatch[1]!, /outline-offset:\s*2px;/);

  // Act 0 Gemini key capsule must render a keyboard focus ring when the inner input has :focus-visible
  const capsuleFocusMatch = onboardingCss.match(
    /\.hi0-os-ob__awakening-capsule:has\(\.hi0-os-ob__awakening-input:focus-visible\)\s*\{([^}]*)\}/,
  );
  assert.ok(
    capsuleFocusMatch,
    '.hi0-os-ob__awakening-capsule:has(.hi0-os-ob__awakening-input:focus-visible) rule must exist',
  );
  assert.match(capsuleFocusMatch[1]!, /outline:\s*2px solid var\(--hi0-focus-ring\);/);
  assert.match(capsuleFocusMatch[1]!, /outline-offset:\s*2px;/);

  // Native email input must not strip outline and must define a :focus-visible ring
  const emailInputMatch = onboardingCss.match(/\.hi0-os-ob__email-input\s*\{([^}]*)\}/);
  assert.ok(emailInputMatch, '.hi0-os-ob__email-input rule must exist');
  assert.doesNotMatch(
    emailInputMatch[1]!,
    /\boutline:\s*none\b/,
    '.hi0-os-ob__email-input must not strip keyboard focus outline',
  );

  const emailFocusMatch = onboardingCss.match(
    /\.hi0-os-ob__email-input:focus-visible\s*\{([^}]*)\}/,
  );
  assert.ok(emailFocusMatch, '.hi0-os-ob__email-input:focus-visible rule must exist');
  assert.match(emailFocusMatch[1]!, /outline:\s*2px solid var\(--hi0-focus-ring\);/);
  assert.match(emailFocusMatch[1]!, /outline-offset:\s*2px;/);
});

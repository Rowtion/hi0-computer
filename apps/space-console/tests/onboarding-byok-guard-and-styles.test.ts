import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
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

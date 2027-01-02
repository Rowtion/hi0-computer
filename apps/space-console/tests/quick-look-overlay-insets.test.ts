import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { createEscapeStack, ESCAPE_LAYER_PRIORITY } from '../src/lib/escape-stack';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

test('Escape stack dismisses expanded Dynamic Island drawer before Quick Look', () => {
  const target = new EventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  let unregisterDrawer: (() => void) | null = null;
  let unregisterQuickLook: (() => void) | null = null;

  unregisterQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unregisterQuickLook?.();
  });
  unregisterDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    dismissed.push('drawer');
    unregisterDrawer?.();
  });

  const makeEscapeEvent = () => {
    const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
    Object.defineProperty(ev, 'key', { value: 'Escape' });
    return ev;
  };

  target.dispatchEvent(makeEscapeEvent());
  assert.deepEqual(dismissed, ['drawer']);

  target.dispatchEvent(makeEscapeEvent());
  assert.deepEqual(dismissed, ['drawer', 'quick-look']);
});

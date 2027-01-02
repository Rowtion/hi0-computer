import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

test('focusProgrammatically ensures tabindex=-1 when needed and calls focus({ preventScroll: true }) with safe fallback', async () => {
  const { focusProgrammatically } = await import('../src/ui');

  assert.equal(focusProgrammatically(null), false);
  assert.equal(focusProgrammatically(undefined), false);

  // Non-focusable element without tabindex gets tabindex="-1" and preventScroll: true
  const attrs = new Map<string, string>();
  const focusCalls: Array<unknown> = [];
  const divEl = {
    matches: () => false,
    hasAttribute: (k: string) => attrs.has(k),
    setAttribute: (k: string, v: string) => {
      attrs.set(k, v);
    },
    focus: (opts?: FocusOptions) => {
      focusCalls.push(opts ?? 'no-args');
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(divEl), true);
  assert.equal(attrs.get('tabindex'), '-1');
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);

  // Natively focusable element does not get tabindex="-1"
  const btnAttrs = new Map<string, string>();
  const btnCalls: Array<unknown> = [];
  const btnEl = {
    matches: () => true,
    hasAttribute: (k: string) => btnAttrs.has(k),
    setAttribute: (k: string, v: string) => {
      btnAttrs.set(k, v);
    },
    focus: (opts?: FocusOptions) => {
      btnCalls.push(opts ?? 'no-args');
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(btnEl), true);
  assert.equal(btnAttrs.has('tabindex'), false);
  assert.deepEqual(btnCalls, [{ preventScroll: true }]);

  // Fallback to focus() when focus({ preventScroll: true }) throws
  const fallbackCalls: Array<unknown> = [];
  const legacyEl = {
    matches: () => false,
    hasAttribute: () => true,
    setAttribute: () => {},
    focus: (opts?: FocusOptions) => {
      fallbackCalls.push(opts ?? 'no-args');
      if (opts) {
        throw new TypeError('FocusOptions not supported');
      }
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(legacyEl), true);
  assert.deepEqual(fallbackCalls, [{ preventScroll: true }, 'no-args']);
});

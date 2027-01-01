import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeFusionCorner,
  normalizeFusionPanelTab,
  resolveFusionRoute,
} from '../src/native-fusion.js';

test('normalizeFusionCorner defaults to bottom-right and accepts all four corners', () => {
  assert.equal(normalizeFusionCorner(undefined), 'bottom-right');
  assert.equal(normalizeFusionCorner(null), 'bottom-right');
  assert.equal(normalizeFusionCorner(''), 'bottom-right');
  assert.equal(normalizeFusionCorner('center'), 'bottom-right');
  assert.equal(normalizeFusionCorner(' BOTTOM-LEFT '), 'bottom-left');
  assert.equal(normalizeFusionCorner('top-left'), 'top-left');
  assert.equal(normalizeFusionCorner('top-right'), 'top-right');
  assert.equal(normalizeFusionCorner('bottom-right'), 'bottom-right');
});

test('normalizeFusionPanelTab defaults to works (Assets Home) and supports chat', () => {
  assert.equal(normalizeFusionPanelTab(undefined), 'works');
  assert.equal(normalizeFusionPanelTab('unknown'), 'works');
  assert.equal(normalizeFusionPanelTab(' ARTIFACTS '), 'works');
  assert.equal(normalizeFusionPanelTab('works'), 'works');
  assert.equal(normalizeFusionPanelTab(' CHAT '), 'chat');
});

test('resolveFusionRoute parses orb, browser, wayland, panel, and dedicated settings routes', () => {
  assert.equal(resolveFusionRoute(''), null);
  assert.equal(resolveFusionRoute('?artifact=abc'), null);
  assert.equal(resolveFusionRoute('?fusion=invalid'), null);

  assert.deepEqual(resolveFusionRoute('?fusion=orb'), {
    mode: 'orb',
    corner: 'bottom-right',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=orb&corner=top-left'), {
    mode: 'orb',
    corner: 'top-left',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=browser'), {
    mode: 'browser',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=wayland&surface=foot-1'), {
    mode: 'wayland',
    surfaceKey: 'foot-1',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=computer'), {
    mode: 'computer',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=panel'), {
    mode: 'panel',
    tab: 'works',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=panel&tab=chat'), {
    mode: 'panel',
    tab: 'chat',
  });
  assert.deepEqual(resolveFusionRoute('?fusion=settings'), {
    mode: 'settings',
  });
});

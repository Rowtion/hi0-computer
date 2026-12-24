import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBootstrapSystemInstruction,
  DEFAULT_BOOTSTRAP_AGENT_NAME,
  normalizeHi0SystemControlPatch,
} from '../src/index.js';

test('DEFAULT_BOOTSTRAP_AGENT_NAME defaults to Zero and bootstrap instructions forbid premature self-naming', () => {
  assert.equal(DEFAULT_BOOTSTRAP_AGENT_NAME, 'Zero');

  const zh = buildBootstrapSystemInstruction('zh-Hans');
  assert.ok(zh.includes('Zero'), 'zh bootstrap prompt must reference Zero as fallback name');
  assert.ok(zh.includes('我正在准备我自己的独立电脑'), 'zh prompt must include natural computer-prep cue');
  assert.ok(zh.includes('complete_bootstrap_identity'), 'zh prompt must reference identity tool');
  assert.ok(zh.includes('[BOOTSTRAP_QUIET_PAUSE]'), 'zh prompt must handle quiet pause cue');
  assert.ok(zh.includes('[BOOTSTRAP_MISSION_RUNNING]'), 'zh prompt must handle mission running cue');

  const en = buildBootstrapSystemInstruction('en');
  assert.ok(en.includes('Zero'), 'en bootstrap prompt must reference Zero as fallback name');
  assert.ok(en.includes('isolated computer'), 'en prompt must mention preparing isolated computer');
  assert.ok(en.includes('complete_bootstrap_identity'), 'en prompt must reference identity tool');
  assert.ok(en.includes('[BOOTSTRAP_QUIET_PAUSE]'), 'en prompt must handle quiet pause cue');
  assert.ok(en.includes('[BOOTSTRAP_MISSION_RUNNING]'), 'en prompt must handle mission running cue');
});

test('normalizeHi0SystemControlPatch normalizes orbDefaultInteraction and scenic wallpaper aliases', () => {
  const textPatch = normalizeHi0SystemControlPatch({ orbDefaultInteraction: 'typing' });
  assert.equal(textPatch?.orbDefaultInteraction, 'text');

  const voicePatch = normalizeHi0SystemControlPatch({ interactionMode: '语音' });
  assert.equal(voicePatch?.orbDefaultInteraction, 'voice');

  const scenicPatch = normalizeHi0SystemControlPatch({ wallpaper: 'scenic' });
  assert.equal(scenicPatch?.wallpaper, 'random');

  const zhScenicPatch = normalizeHi0SystemControlPatch({ wallpaper: '自然风景' });
  assert.equal(zhScenicPatch?.wallpaper, 'random');
});

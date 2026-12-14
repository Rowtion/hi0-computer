import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isHandoffVisible,
  resolveHandoffTargetApp,
} from '../src/chat/security-helpers';

test('handoff visibility and target resolution handle AWAITING_HUMAN cleanly', () => {
  assert.equal(isHandoffVisible('HUMAN_TAKEOVER'), false);
  assert.equal(isHandoffVisible('AGENT_CONTROL'), false);
  assert.equal(isHandoffVisible('PAUSED'), false);
  assert.equal(isHandoffVisible('AWAITING_HUMAN'), true);

  assert.equal(resolveHandoffTargetApp(), 'chromium');
});

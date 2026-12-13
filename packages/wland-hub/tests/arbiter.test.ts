import assert from 'node:assert/strict';
import test from 'node:test';
import { InputArbiter } from '../src/index.ts';

test('human takeover blocks all agent observation, shell, and UI tools', () => {
  const arbiter = new InputArbiter();
  assert.equal(arbiter.guardMcpTool('shell_exec'), null);

  const fx = arbiter.takeover('console-1');
  assert.equal(fx.releaseAllPressedInputs, true);
  assert.equal(fx.snapshot.state, 'HUMAN_TAKEOVER');
  assert.equal(arbiter.canForwardClientDisplayCall('console-1'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('console-2'), false);

  for (const tool of ['shell_exec', 'ui_observe', 'ui_screenshot', 'ui_act', 'workspace_files'] as const) {
    const blocked = arbiter.guardMcpTool(tool);
    assert.ok(blocked);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(blocked.disposition.delivery, 'not_delivered');
    assert.equal(blocked.disposition.retry, 'reobserve_first');
  }
});

test('handback increments epoch, requests clipboard clear, and invalidates stale refs', () => {
  const arbiter = new InputArbiter();
  arbiter.takeover('console-1');

  const handback = arbiter.handback('console-1');
  assert.equal(handback.clearClipboard, true);
  assert.equal(handback.releaseAllPressedInputs, true);
  assert.equal(handback.snapshot.state, 'AGENT_CONTROL');
  assert.equal(handback.snapshot.epoch, 1);

  const stale = arbiter.guardMcpTool('ui_act', { ref: '@e0:snap1:n2' });
  assert.ok(stale);
  assert.equal(stale.error?.code, 'STALE_EPOCH');

  const fresh = arbiter.guardMcpTool('ui_act', { ref: '@e1:snap2:n2' });
  assert.equal(fresh, null);
});

test('unlocked idleYield permits any local human console client while locked takeover stays exclusive', () => {
  const arbiter = new InputArbiter();
  arbiter.takeover('local-console', { locked: false, idleYield: true });
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);

  arbiter.takeover('mcp-console', { locked: true, idleYield: false });
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), false);
});

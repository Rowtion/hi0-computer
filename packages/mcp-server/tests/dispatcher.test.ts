import assert from 'node:assert/strict';
import test from 'node:test';
import { CODE_MODE_TOOL_NAMES } from '@hi0/protocol';
import {
  formatToolCallJsonRpcResult,
  InputArbiter,
  isConcurrentDispatchMcpRequest,
  isConcurrentReadOnlyMcpRequest,
} from '@hi0/wland-hub';
import { buildMcpServerInstructions, CODE_MODE_MCP_TOOL_DEFINITIONS } from '../src/index.ts';

test('CODE_MODE_MCP_TOOL_DEFINITIONS matches the 4 external Code Mode tools in exact order', () => {
  assert.deepEqual(
    CODE_MODE_MCP_TOOL_DEFINITIONS.map((item) => item.name),
    [...CODE_MODE_TOOL_NAMES],
  );
  const instructions = buildMcpServerInstructions({ userId: 'codex' });
  assert.match(instructions, /Code Mode/i);
  assert.match(instructions, /pure-Wayland/i);
  assert.equal(instructions.includes('ui_observe'), false);
  assert.equal(instructions.includes('/host/'), false);
});

test('McpProtocolCore formats tool replies without leaking _meta and classifies read-only calls', () => {
  const arbiter = new InputArbiter();
  arbiter.takeover('console-1');
  const blocked = arbiter.guardMcpTool('shell_exec');
  assert.ok(blocked);
  assert.equal(blocked.error?.code, 'HUMAN_IN_CONTROL');

  const formatted = formatToolCallJsonRpcResult('hi0_execute', {
    ok: true,
    data: {
      result: { done: true },
      screenshotBase64: 'iVBORw0KGgo=',
      screenshotMimeType: 'image/png',
    },
    _meta: { 'hi0/viewer': { token: 'secret-viewer-token' } },
  });
  assert.equal(formatted.isError, false);
  assert.equal(formatted.content[0]?.type, 'image');
  assert.equal(JSON.stringify(formatted.content).includes('secret-viewer-token'), false);
  assert.deepEqual(formatted._meta, { 'hi0/viewer': { token: 'secret-viewer-token' } });

  assert.equal(isConcurrentReadOnlyMcpRequest({ method: 'tools/list' }), true);
  assert.equal(
    isConcurrentReadOnlyMcpRequest({
      method: 'tools/call',
      params: { name: 'hi0_search', arguments: { query: 'browser' } },
    }),
    true,
  );
  assert.equal(
    isConcurrentReadOnlyMcpRequest({
      method: 'tools/call',
      params: { name: 'hi0_execute', arguments: { code: 'hi0.result(1)' } },
    }),
    false,
  );
  assert.equal(
    isConcurrentDispatchMcpRequest({
      method: 'tools/call',
      params: { name: 'hi0_execute', arguments: { code: 'hi0.result(1)' } },
    }),
    true,
  );
  assert.equal(
    isConcurrentDispatchMcpRequest({
      method: 'tools/call',
      params: { name: 'ui_act', arguments: { action: 'click', x: 10, y: 10 } },
    }),
    false,
  );
  assert.equal(
    isConcurrentDispatchMcpRequest({
      method: 'tools/call',
      params: { name: 'workspace_files', arguments: { action: 'write', path: '/workspace/a.txt' } },
    }),
    false,
  );
});

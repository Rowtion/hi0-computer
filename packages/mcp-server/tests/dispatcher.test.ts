import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODE_MODE_TOOL_NAMES } from '@hi0/protocol';
import {
  formatToolCallJsonRpcResult,
  InputArbiter,
  isConcurrentDispatchMcpRequest,
  isConcurrentReadOnlyMcpRequest,
} from '@hi0/wland-hub';
import {
  ALL_EXTERNAL_MCP_TOOL_DEFINITIONS,
  buildMcpServerInstructions,
  CODE_MODE_MCP_TOOL_DEFINITIONS,
} from '../src/index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function extractSmokeScriptMcpContract(scriptPath: string): {
  expectedTools: string[];
  stdoutToolCount: number;
} {
  const source = readFileSync(scriptPath, 'utf8');
  const toolsMatch = source.match(/const expectedTools\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(toolsMatch?.[1], `Expected expectedTools array in ${scriptPath}`);
  const expectedTools = Array.from(
    toolsMatch[1].matchAll(/['"]([^'"]+)['"]/g),
    (match) => match[1] as string,
  );

  const countMatch = source.match(/MCP_E2E_OK tools=(\d+)/);
  assert.ok(countMatch?.[1], `Expected MCP_E2E_OK tools=<count> check in ${scriptPath}`);

  return {
    expectedTools,
    stdoutToolCount: Number(countMatch[1]),
  };
}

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

test('desktop smoke scripts expect the exact same external MCP tools as ALL_EXTERNAL_MCP_TOOL_DEFINITIONS', () => {
  const expectedToolNames = ALL_EXTERNAL_MCP_TOOL_DEFINITIONS.map((item) => item.name);
  const smokeScripts = [
    resolve(REPO_ROOT, 'scripts/e2e-win-smoke.ps1'),
    resolve(REPO_ROOT, 'scripts/e2e-mac-smoke.sh'),
  ];

  for (const scriptPath of smokeScripts) {
    const contract = extractSmokeScriptMcpContract(scriptPath);
    assert.equal(
      contract.expectedTools.length,
      expectedToolNames.length,
      `Expected ${expectedToolNames.length} tools in ${scriptPath}`,
    );
    assert.deepEqual(
      contract.expectedTools,
      expectedToolNames,
      `Tool list mismatch in ${scriptPath}`,
    );
    assert.equal(
      contract.stdoutToolCount,
      expectedToolNames.length,
      `Expected MCP_E2E_OK tools=${expectedToolNames.length} in ${scriptPath}`,
    );
  }
});

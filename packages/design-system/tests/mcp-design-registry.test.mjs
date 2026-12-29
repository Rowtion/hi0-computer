import assert from 'node:assert/strict';
import * as http from 'node:http';
import test from 'node:test';
import { createDesignRegistryServer } from '../scripts/mcp-design-registry.mjs';

test('Local read-only HTTP MCP Design Registry serves Cloud × Abyss tokens, UI components, and guardrails', async () => {
  const { server } = createDesignRegistryServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.readonly, true);
    assert.match(health.system, /Cloud × Abyss/);

    // 2. Rejects write/mutating HTTP methods (405) & cross-origin requests (403)
    const putRes = await fetch(`${baseUrl}/mcp`, { method: 'PUT', body: '{}' });
    assert.equal(putRes.status, 405);
    const evilOriginRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(evilOriginRes.status, 403);

    // Rejects DNS-rebinding Host (`attacker.example:<port>`), wrong-port Host, cross-port Origin, and cross-site Sec-Fetch-Site
    const rawHostStatus = (headers) =>
      new Promise((resolveStatus, rejectReq) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/health', method: 'GET', headers },
          (res) => {
            res.resume();
            res.on('end', () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on('error', rejectReq);
        req.end();
      });
    assert.equal(await rawHostStatus({ Host: `attacker.example:${port}` }), 403);
    assert.equal(await rawHostStatus({ Host: `127.0.0.1:${port === 3000 ? 3001 : 3000}` }), 403);
    assert.equal(
      await rawHostStatus({
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port === 3000 ? 3001 : 3000}`,
      }),
      403,
    );
    assert.equal(
      await rawHostStatus({ Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' }),
      403,
    );

    const rpc = async (method, params = {}) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    // 3. Initialize & tools/list
    const init = await rpc('initialize');
    assert.equal(init.result.serverInfo.name, 'hi0-design-system-registry');

    const toolsList = await rpc('tools/list');
    const names = toolsList.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'design_get_tokens',
      'design_list_components',
      'design_get_component',
      'design_get_guardrails',
    ]);
    for (const tool of toolsList.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
    }

    // 4. Read tokens -> confirms glassBlur === '0px' & sanctioned OS frosted token osSurfaceBlur
    const sigRes = await rpc('tools/call', {
      name: 'design_get_tokens',
      arguments: { section: 'signature' },
    });
    assert.equal(sigRes.result.structuredContent.signature.glassBlur, '0px');
    assert.equal(
      sigRes.result.structuredContent.signature.osSurfaceBlur,
      'blur(24px) saturate(155%)',
    );

    // 5. List canonical UI components & fetch component source (rejecting traversal)
    const compRes = await rpc('tools/call', {
      name: 'design_list_components',
      arguments: { query: 'Button' },
    });
    assert.ok(compRes.result.structuredContent.components.length >= 1);

    const srcRes = await rpc('tools/call', {
      name: 'design_get_component',
      arguments: { name: 'Button' },
    });
    assert.ok(srcRes.result.structuredContent.source.length > 0);
    assert.match(srcRes.result.structuredContent.file, /^apps\/space-console\/src\/ui\//);

    const traversalRes = await rpc('tools/call', {
      name: 'design_get_component',
      arguments: { name: '../../package.json' },
    });
    assert.equal(traversalRes.error?.code, -32602);

    // 6. Read guardrails + resources/read
    const guardRes = await rpc('tools/call', {
      name: 'design_get_guardrails',
      arguments: { includeFullDoc: false },
    });
    assert.ok(
      guardRes.result.structuredContent.rules.some((r) => r.includes('backdrop-filter')),
    );

    const resRead = await rpc('resources/read', { uri: 'hi0://design-system/DESIGN.md' });
    assert.match(resRead.result.contents[0].text, /Cloud × Abyss/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

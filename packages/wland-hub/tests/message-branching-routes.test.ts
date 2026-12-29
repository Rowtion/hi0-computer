import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ManagedSessionDetail, ManagedSessionEvent } from '@hi0/protocol';
import { createDurableManagedAgentBackend } from '../src/managed-agent-host.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-branch-routes-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function openSseReader(url: string, headers: Record<string, string>) {
  const events: ManagedSessionEvent[] = [];
  let buffer = '';

  const conn = await new Promise<{ destroy: () => void }>((resolveConn, rejectConn) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              const rawJson = line.slice(5).trim();
              if (rawJson) {
                events.push(JSON.parse(rawJson) as ManagedSessionEvent);
              }
            }
          }
        }
      });
      resolveConn({
        destroy: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        rejectConn(err);
      }
    });
    req.end();
  });

  async function waitForEvent(
    predicate: (ev: ManagedSessionEvent) => boolean,
    timeoutMs = 10_000,
  ): Promise<ManagedSessionEvent> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for SSE event; saw: ${events.map((e) => e.type).join(', ')}`,
    );
  }

  return { ...conn, events, waitForEvent };
}

async function waitForIdleSession(
  hubUrl: string,
  sessionPath: string,
  headers: Record<string, string>,
  minMessages = 1,
): Promise<ManagedSessionDetail> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${hubUrl}${sessionPath}`, { headers });
    const data = (await res.json()) as { session?: ManagedSessionDetail };
    const sess = data.session;
    if (
      sess &&
      sess.status !== 'running' &&
      sess.messages.length >= minMessages
    ) {
      return sess;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timed out waiting for session to reach idle state');
}

describe('Managed Agent message branching HTTP routes, 409 streaming guard, epoch isolation, and SSE sync', () => {
  it('supports edit, regenerate, branch switching, isolates epoch context from abandoned branches, and enforces 409 while streaming', async () => {
    const recordedRequests: Array<{ bodyText: string }> = [];
    let replyIndex = 0;
    let holdNextTurn = false;
    const turnHold: { release: (() => void) | null; started: (() => void) | null } = {
      release: null,
      started: null,
    };

    const llmServer: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', async () => {
        recordedRequests.push({ bodyText: body });
        replyIndex += 1;
        const replyNum = replyIndex;

        if (holdNextTurn) {
          holdNextTurn = false;
          turnHold.started?.();
          await new Promise<void>((resolve) => {
            turnHold.release = resolve;
          });
        }

        const content = `ASSISTANT_REPLY_${replyNum}`;
        const parsed = JSON.parse(body) as { stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${replyNum}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${replyNum}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl_${replyNum}`,
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const llmPort = (llmServer.address() as { port: number }).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          turnHold.release?.();
          llmServer.close(() => resolve());
        }),
    );

    const baseDataDir = makeTempDir('data');
    const workspaceDir = makeTempDir('ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      managedAgentBackend: (ctx) => createDurableManagedAgentBackend(ctx),
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        model: 'gpt-5.4',
        apiKey: 'sk-branch-test-key',
        effortMode: 'low',
      }),
    });
    assert.equal(cfgRes.status, 200);

    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Branch Routes Test' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = (await createRes.json()) as { session: { id: string } };
    const sessionPath = `/api/managed/sessions/${encodeURIComponent(session.id)}`;

    const sse = await openSseReader(
      `${hub.url}/api/managed/events?sessionId=${encodeURIComponent(session.id)}`,
      { 'X-Hi0-Session-Token': hub.sessionToken },
    );
    closers.push(async () => sse.destroy());

    // 1. Send initial prompt -> u1 + a1
    const p1Res = await fetch(`${hub.url}${sessionPath}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'ALPHA_UNIQUE_PROMPT_V1' }),
    });
    assert.equal(p1Res.status, 200);
    const afterP1 = await waitForIdleSession(hub.url, sessionPath, authHeaders, 2);
    assert.equal(afterP1.messages.length, 2);
    const u1 = afterP1.messages[0]!;
    const a1 = afterP1.messages[1]!;
    assert.equal(u1.role, 'user');
    assert.equal(a1.role, 'assistant');
    assert.equal(a1.text, 'ASSISTANT_REPLY_1');

    // 2. Regenerate a1 -> produces a1_v2 (ASSISTANT_REPLY_2)
    const regenRes = await fetch(
      `${hub.url}${sessionPath}/messages/${encodeURIComponent(a1.id)}/regenerate`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(regenRes.status, 200);
    const afterRegen = await waitForIdleSession(hub.url, sessionPath, authHeaders, 2);
    assert.equal(afterRegen.messages.length, 2);
    const a1v2 = afterRegen.messages[1]!;
    assert.equal(a1v2.text, 'ASSISTANT_REPLY_2');
    assert.equal(a1v2.siblingCount, 2);
    assert.equal(a1v2.siblingIndex, 1);
    assert.deepEqual(a1v2.siblingIds, [a1.id, a1v2.id]);
    // Regenerate request must NOT include abandoned ASSISTANT_REPLY_1 in LLM context
    const regenReqBody = recordedRequests.at(-1)?.bodyText ?? '';
    assert.equal(
      regenReqBody.includes('ASSISTANT_REPLY_1'),
      false,
      'Regenerated turn must not leak prior abandoned assistant reply into LLM context',
    );

    // 3. Edit u1 -> creates sibling u1_v2 with BETA_UNIQUE_PROMPT_V2 -> ASSISTANT_REPLY_3
    const editRes = await fetch(
      `${hub.url}${sessionPath}/messages/${encodeURIComponent(u1.id)}/edit`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'BETA_UNIQUE_PROMPT_V2' }),
      },
    );
    assert.equal(editRes.status, 200);
    const afterEdit = await waitForIdleSession(hub.url, sessionPath, authHeaders, 2);
    assert.equal(afterEdit.messages.length, 2);
    const u1v2 = afterEdit.messages[0]!;
    const a2 = afterEdit.messages[1]!;
    assert.equal(u1v2.text, 'BETA_UNIQUE_PROMPT_V2');
    assert.equal(u1v2.siblingCount, 2);
    assert.equal(u1v2.siblingIndex, 1);
    assert.equal(a2.text, 'ASSISTANT_REPLY_3');

    // Verify epoch isolation: LLM request for edited root prompt must NOT contain ALPHA_UNIQUE_PROMPT_V1 or ASSISTANT_REPLY_2
    const editReqBody = recordedRequests.at(-1)?.bodyText ?? '';
    assert.equal(
      editReqBody.includes('ALPHA_UNIQUE_PROMPT_V1'),
      false,
      'Edited root branch must not leak abandoned prompt v1',
    );
    const idxReply2 = editReqBody.indexOf('ASSISTANT_REPLY_2');
    assert.equal(
      idxReply2,
      -1,
      `Edited root branch must not leak abandoned reply v2: ${idxReply2 >= 0 ? editReqBody.slice(Math.max(0, idxReply2 - 200), idxReply2 + 200) : ''}`,
    );

    // 4. Switch branch back to u1 -> SSE emits session.updated with messages, and GET returns [u1, a1v2]
    const sseCountBeforeSwitch = sse.events.length;
    const switchRes = await fetch(
      `${hub.url}${sessionPath}/messages/${encodeURIComponent(u1.id)}/branch`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(switchRes.status, 200);
    const switchJson = (await switchRes.json()) as { ok: boolean; session: ManagedSessionDetail };
    assert.equal(switchJson.ok, true);
    assert.deepEqual(
      switchJson.session.messages.map((m) => m.id),
      [u1.id, a1v2.id],
    );

    const updatedEv = (await sse.waitForEvent(
      (ev) =>
        sse.events.indexOf(ev) >= sseCountBeforeSwitch &&
        ev.type === 'session.updated' &&
        Array.isArray(ev.messages) &&
        ev.messages[0]?.id === u1.id,
    )) as Extract<ManagedSessionEvent, { type: 'session.updated' }>;
    assert.deepEqual(
      updatedEv.messages?.map((m) => m.id),
      [u1.id, a1v2.id],
    );

    // 5. While a turn is actively streaming, edit / regenerate / branch MUST return 409 Conflict
    const startedPromise = new Promise<void>((resolve) => {
      turnHold.started = resolve;
    });
    holdNextTurn = true;
    const streamingPromptRes = await fetch(`${hub.url}${sessionPath}/prompt`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'HOLD_THIS_STREAMING_TURN' }),
    });
    assert.equal(streamingPromptRes.status, 200);
    await startedPromise;

    const [edit409, regen409, branch409] = await Promise.all([
      fetch(`${hub.url}${sessionPath}/messages/${encodeURIComponent(u1.id)}/edit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Should fail 409' }),
      }),
      fetch(`${hub.url}${sessionPath}/messages/${encodeURIComponent(a1v2.id)}/regenerate`, {
        method: 'POST',
        headers: authHeaders,
      }),
      fetch(`${hub.url}${sessionPath}/messages/${encodeURIComponent(u1v2.id)}/branch`, {
        method: 'POST',
        headers: authHeaders,
      }),
    ]);

    assert.equal(edit409.status, 409);
    assert.equal(regen409.status, 409);
    assert.equal(branch409.status, 409);

    // Release held turn so shutdown is clean
    turnHold.release?.();
    await waitForIdleSession(hub.url, sessionPath, authHeaders, 4);
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ManagedSessionStore } from '@hi0/managed-agent';
import { createManagedAgentHost } from '../src/managed-agent-host.js';

test('ManagedSessionStore persists and rehydrates imageCount for image-only user messages across reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-img-msg-store-'));
  const dbPath = join(dir, 'managed.db');
  try {
    const store1 = new ManagedSessionStore({ dbPath });
    const main = store1.createSession({
      title: 'Hi0',
      sessionKind: 'main',
      desktopSlot: 0,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    });
    const appended = store1.appendMessage({
      sessionId: main.id,
      role: 'user',
      text: '',
      channel: 'text',
      imageCount: 2,
    });
    assert.equal(appended.text, '');
    assert.equal(appended.imageCount, 2);
    store1.close();

    // Reopen from disk to verify persistence after reload
    const store2 = new ManagedSessionStore({ dbPath });
    const detail = store2.getSessionDetail(main.id);
    assert.ok(detail);
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0]?.text, '');
    assert.equal(detail.messages[0]?.imageCount, 2);
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host.interact mirrors image-only drawer turns into the main session with imageCount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-img-interact-'));
  const host = createManagedAgentHost({
    workspaceDir: dir,
    baseDataDir: dir,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: dir,
      defaultSpaceDir: dir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getSessionTracker: () => null,
    listOutputsWithOwners: async () => [],
    recordMcpClient: () => 'hi0-builtin',
  } as unknown as Parameters<typeof createManagedAgentHost>[0]);
  try {
    const res = await host.interact({
      text: '',
      channel: 'drawer',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    });
    assert.equal(res.routedTo, 'new_task_desktop');
    const mainDetail = host.getSession(res.mainSessionId);
    assert.ok(mainDetail);
    const mirroredUserMsg = mainDetail.messages.find(
      (m) => m.role === 'user' && m.linkedSessionId === res.desktopSessionId,
    );
    assert.ok(mirroredUserMsg, 'Image-only turn must be mirrored into main session');
    assert.equal(mirroredUserMsg.text, '');
    assert.equal(mirroredUserMsg.imageCount, 1);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

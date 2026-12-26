import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  type DesktopNotificationEvent,
  type DesktopNotificationPreferences,
} from '@hi0/protocol';
import {
  DesktopNotificationDispatcher,
  MAX_INDIVIDUAL_NOTIFICATIONS_PER_WINDOW,
  NOTIFICATION_BURST_WINDOW_MS,
  sanitizeNotificationLabel,
} from '../src/desktop-notifications.js';
import { HI0_SHELL_CMD_PREFIX } from '../src/shell-wake.js';
import { createHubServer } from '../src/server.js';

test('DesktopNotificationDispatcher deduplicates by stable event ID and caps bursts to 3 individual + 1 rollup', () => {
  let nowMs = 1_000_000;
  const shellLines: string[] = [];
  const sseEvents: DesktopNotificationEvent[] = [];

  const dispatcher = new DesktopNotificationDispatcher({
    getPreferences: () => ({ ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES }),
    writeShellCommand: (line) => shellLines.push(line),
    now: () => nowMs,
    rollupCoalesceMs: 500,
  });
  const unsub = dispatcher.subscribe((ev) => sseEvents.push(ev));

  try {
    // Duplicate event ID is ignored
    const first = dispatcher.dispatch({
      id: 'completed:sess-1:turn-1',
      kind: 'task_completed',
      sessionId: 'sess-1',
      sessionTitle: 'Report draft',
    });
    assert.equal(first.status, 'dispatched');

    const dup = dispatcher.dispatch({
      id: 'completed:sess-1:turn-1',
      kind: 'task_completed',
      sessionId: 'sess-1',
      sessionTitle: 'Report draft',
    });
    assert.equal(dup.status, 'deduplicated');

    // Trigger 4 more distinct events within 10 seconds (5 total)
    for (let i = 2; i <= 5; i += 1) {
      nowMs += 200;
      dispatcher.dispatch({
        id: `completed:sess-${i}:turn-${i}`,
        kind: 'task_completed',
        sessionId: `sess-${i}`,
        sessionTitle: `Task ${i}`,
      });
    }

    // Before rollup flush: exactly 3 individual banners posted
    assert.equal(sseEvents.length, MAX_INDIVIDUAL_NOTIFICATIONS_PER_WINDOW);
    assert.equal(shellLines.length, MAX_INDIVIDUAL_NOTIFICATIONS_PER_WINDOW);

    // Flush rollup: 1 rollup banner summarizing the 2 extra events
    const rollup = dispatcher.flushPendingRollup();
    assert.ok(rollup);
    assert.equal(rollup.isRollup, true);
    assert.equal(rollup.rollupCount, 2);
    assert.equal(sseEvents.length, 4);
    assert.equal(shellLines.length, 4);

    // A 6th event inside the same 10s window does not emit a second rollup
    nowMs += 500;
    const sixth = dispatcher.dispatch({
      id: 'completed:sess-6:turn-6',
      kind: 'task_completed',
      sessionId: 'sess-6',
      sessionTitle: 'Task 6',
    });
    assert.equal(sixth.status, 'suppressed_burst');
    assert.equal(sseEvents.length, 4);

    // Verify __HI0_SHELL_CMD__ payload format
    assert.ok(shellLines[0]!.startsWith(HI0_SHELL_CMD_PREFIX));
    const parsedCmd = JSON.parse(shellLines[0]!.slice(HI0_SHELL_CMD_PREFIX.length)) as Record<
      string,
      unknown
    >;
    assert.equal(parsedCmd.action, 'notify');
    assert.equal(parsedCmd.kind, 'task_completed');
    assert.equal(parsedCmd.sessionId, 'sess-1');

    // Advance past the 10s burst window: individual banners resume
    nowMs += NOTIFICATION_BURST_WINDOW_MS + 100;
    const afterWindow = dispatcher.dispatch({
      id: 'completed:sess-7:turn-7',
      kind: 'task_completed',
      sessionId: 'sess-7',
      sessionTitle: 'Task 7',
    });
    assert.equal(afterWindow.status, 'dispatched');
    assert.equal(sseEvents.length, 5);
  } finally {
    unsub();
    dispatcher.close();
  }
});

test('DesktopNotificationDispatcher suppresses focused matching session and respects category preferences', () => {
  const prefs: DesktopNotificationPreferences = {
    ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  };
  const emitted: DesktopNotificationEvent[] = [];

  const dispatcher = new DesktopNotificationDispatcher({
    getPreferences: () => prefs,
    writeShellCommand: () => {},
  });
  dispatcher.subscribe((ev) => emitted.push(ev));

  try {
    // Focused on sess-a -> suppress sess-a, allow sess-b
    dispatcher.updateFocusState({ focused: true, sessionId: 'sess-a' });
    const sameSession = dispatcher.dispatch({
      id: 'completed:sess-a:1',
      kind: 'task_completed',
      sessionId: 'sess-a',
      sessionTitle: 'Session A',
    });
    assert.equal(sameSession.status, 'suppressed_focus');

    const otherSession = dispatcher.dispatch({
      id: 'completed:sess-b:1',
      kind: 'task_completed',
      sessionId: 'sess-b',
      sessionTitle: 'Session B',
    });
    assert.equal(otherSession.status, 'dispatched');

    // Focused window suppresses global approval banner
    const focusedApproval = dispatcher.dispatch({
      id: 'folder_approval:req-1',
      kind: 'folder_approval',
      approvalId: 'req-1',
      folderName: 'docs',
      targetView: 'folder_approval',
    });
    assert.equal(focusedApproval.status, 'suppressed_focus');

    // Unfocused window allows approval banner
    dispatcher.updateFocusState({ focused: false, sessionId: null });
    const unfocusedApproval = dispatcher.dispatch({
      id: 'folder_approval:req-2',
      kind: 'folder_approval',
      approvalId: 'req-2',
      folderName: 'docs',
      targetView: 'folder_approval',
    });
    assert.equal(unfocusedApproval.status, 'dispatched');

    // Disable completions category -> completions suppressed, errors still delivered
    prefs.completions = false;
    const disabledCompletion = dispatcher.dispatch({
      id: 'completed:sess-c:1',
      kind: 'task_completed',
      sessionId: 'sess-c',
    });
    assert.equal(disabledCompletion.status, 'suppressed_preferences');

    const enabledError = dispatcher.dispatch({
      id: 'failed:sess-c:1',
      kind: 'task_failed',
      sessionId: 'sess-c',
    });
    assert.equal(enabledError.status, 'dispatched');

    // Master toggle off -> everything suppressed
    prefs.enabled = false;
    const masterOff = dispatcher.dispatch({
      id: 'budget:sess-c:1',
      kind: 'budget_stopped',
      sessionId: 'sess-c',
    });
    assert.equal(masterOff.status, 'suppressed_preferences');
    assert.equal(emitted.length, 3);
  } finally {
    dispatcher.close();
  }
});

test('sanitizeNotificationLabel strips control characters and redacts secrets', () => {
  const raw = 'Deploy key sk-1234567890abcdefghijklmnop\nline2\tsecret';
  const sanitized = sanitizeNotificationLabel(raw, 80);
  assert.ok(!sanitized.includes('sk-1234567890'));
  assert.ok(!sanitized.includes('\n'));
  assert.ok(!sanitized.includes('\t'));
});

test('Hub persists notification preferences and streams desktop.notification over /api/managed/events?notifications=1', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-notif-hub-'));
  const shellCommands: Array<Record<string, unknown>> = [];

  const hub = await createHubServer({
    port: 0,
    workspaceDir: join(tmpRoot, 'workspace'),
    baseDataDir: join(tmpRoot, 'data'),
    onShellCommand: (line) => {
      if (line.startsWith(HI0_SHELL_CMD_PREFIX)) {
        shellCommands.push(
          JSON.parse(line.slice(HI0_SHELL_CMD_PREFIX.length)) as Record<string, unknown>,
        );
      }
    },
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // Default preferences are all enabled
    const getRes = await fetch(`${hub.url}/api/notifications/preferences`, {
      headers: authHeaders,
    });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      ok: boolean;
      preferences: DesktopNotificationPreferences;
    };
    assert.equal(getBody.ok, true);
    assert.deepEqual(getBody.preferences, DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES);

    // Connect external-hub SSE notification subscriber
    const sseController = new AbortController();
    const sseRes = await fetch(`${hub.url}/api/managed/events?notifications=1`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const readNextNotification = async (): Promise<DesktopNotificationEvent> => {
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE stream ended unexpectedly');
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (frame.includes('event: desktop.notification')) {
            const dataLine = frame
              .split('\n')
              .find((line) => line.startsWith('data: '));
            if (dataLine) {
              return JSON.parse(dataLine.slice('data: '.length)) as DesktopNotificationEvent;
            }
          }
        }
      }
    };

    // Configure provider & run a managed-agent turn
    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        apiKey: 'sk-ant-test-key-000000000000',
      }),
    });
    assert.equal(cfgRes.status, 200);

    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Quarterly Analysis' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { session: { id: string } };
    const sessionId = created.session.id;

    const notifPromise = readNextNotification();

    const promptRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Run the report' }),
      },
    );
    assert.equal(promptRes.ok, true);

    const sseNotif = await notifPromise;
    assert.equal(sseNotif.kind, 'task_completed');
    assert.equal(sseNotif.sessionId, sessionId);
    assert.equal(sseNotif.title, 'Task completed');
    assert.ok(sseNotif.body.includes('Quarterly Analysis'));

    const notifyCmd = shellCommands.find(
      (c) => c.action === 'notify' && c.sessionId === sessionId,
    );
    assert.ok(notifyCmd, 'Expected __HI0_SHELL_CMD__ notify command');

    // Disable completions via PATCH /api/notifications/preferences
    const patchRes = await fetch(`${hub.url}/api/notifications/preferences`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ completions: false }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      ok: boolean;
      preferences: DesktopNotificationPreferences;
    };
    assert.equal(patched.preferences.completions, false);
    assert.equal(patched.preferences.errors, true);

    sseController.abort();
  } finally {
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

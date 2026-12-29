import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LiveControlStateReconciler,
  type LiveControlCommand,
  type LiveControlConnectParams,
  type LiveControlReconcileOptions,
  type LiveControlStateSnapshot,
} from '../src/managed-agent/live-control-state-reconciler';

test('LiveControlStateReconciler resolves reconnect and WebRTC fallback URL params from latest desired state while preserving bootstrap null', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-initial',
    voice: 'Zephyr',
  });

  const initialConnect: LiveControlConnectParams = reconciler.beginConnection({
    bootstrapActive: false,
  });
  assert.deepEqual(initialConnect, { sessionId: 'sess-initial', voice: 'Zephyr' });

  // Normal live.ready matching URL params must NOT emit redundant switches
  const ready = reconciler.confirmLiveReady({ sessionId: 'sess-initial', voice: 'Zephyr' });
  assert.equal(ready.shouldSyncVoicePreference, true);
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Mid-call session & voice switch
  assert.equal(reconciler.setDesiredSessionId('sess-next'), true);
  assert.equal(reconciler.setDesiredVoice('Aoede'), true);
  const midCallCommands: LiveControlCommand[] = reconciler.reconcile({ socketOpen: true });
  assert.deepEqual(midCallCommands, [
    { type: 'session.switch', sessionId: 'sess-next' },
    { type: 'voice.switch', voice: 'Aoede', announce: true },
  ]);

  // Network drop -> reconnect / WebRTC fallback must use latest desired state and reset last-sent tracking
  const reconnectParams = reconciler.beginConnection({ bootstrapActive: false });
  assert.deepEqual(reconnectParams, { sessionId: 'sess-next', voice: 'Aoede' });
  const snap: LiveControlStateSnapshot = reconciler.getSnapshot();
  assert.equal(snap.lastSentSessionId, null);
  assert.equal(snap.lastSentVoice, null);
  assert.equal(snap.confirmedSessionId, null);
  assert.equal(snap.confirmedVoice, null);

  // Bootstrap mode always binds sessionId to null and suppresses session.switch
  const bootstrapParams = reconciler.beginConnection({ bootstrapActive: true });
  assert.deepEqual(bootstrapParams, { sessionId: null, voice: 'Aoede' });
  const bootstrapOpts: LiveControlReconcileOptions = {
    socketOpen: true,
    bootstrapActive: true,
  };
  assert.deepEqual(reconciler.reconcile(bootstrapOpts), []);
});

test('LiveControlStateReconciler replays mid-connect session and voice switches on open/live.ready without clobbering voice preference or duplicating', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-a',
    voice: 'Zephyr',
  });

  // Socket begins CONNECTING with sess-a / Zephyr
  assert.deepEqual(reconciler.beginConnection({ bootstrapActive: false }), {
    sessionId: 'sess-a',
    voice: 'Zephyr',
  });

  // While socket is CONNECTING (not OPEN), user switches session and voice
  reconciler.setDesiredSessionId('sess-b');
  reconciler.setDesiredVoice('Kore');
  assert.deepEqual(reconciler.reconcile({ socketOpen: false }), []);

  // Socket opens -> reconciler immediately replays pending switches
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-b' },
    { type: 'voice.switch', voice: 'Kore', announce: true },
  ]);

  // Server sends live.ready for the original URL params (race before switch processed)
  const readyConfirm = reconciler.confirmLiveReady({
    sessionId: 'sess-a',
    voice: 'Zephyr',
  });
  // Must NOT overwrite the user's newer 'Kore' preference back to 'Zephyr'
  assert.equal(readyConfirm.shouldSyncVoicePreference, false);
  // Must NOT emit duplicate switch commands since sess-b / Kore were already sent on this socket
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Server confirms the switches
  reconciler.confirmSessionSwitched('sess-b');
  assert.equal(reconciler.confirmVoice('Kore', { serverInitiated: true }), true);
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);
});

test('LiveControlStateReconciler replays after live.ready when server ignores URL params or send fails transiently', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-1',
    voice: 'Zephyr',
  });

  reconciler.beginConnection({ bootstrapActive: false });
  reconciler.setDesiredSessionId('sess-2');
  reconciler.setDesiredVoice('Puck');

  // Simulate a transient socket send failure on onopen
  const failedDispatched = reconciler.reconcile({ socketOpen: true }, () => false);
  assert.deepEqual(failedDispatched, []);
  assert.equal(reconciler.getSnapshot().lastSentSessionId, null);
  assert.equal(reconciler.getSnapshot().lastSentVoice, null);

  // On live.ready, reconciler retries because the earlier send failed
  reconciler.confirmLiveReady({ sessionId: 'sess-1', voice: 'Zephyr' });
  const sent: LiveControlCommand[] = [];
  const retried = reconciler.reconcile({ socketOpen: true }, (cmd) => {
    sent.push(cmd);
    return true;
  });
  assert.deepEqual(retried, [
    { type: 'session.switch', sessionId: 'sess-2' },
    { type: 'voice.switch', voice: 'Puck', announce: true },
  ]);
  assert.deepEqual(sent, retried);
});

test('LiveControlStateReconciler coalesces rapid switches during backoff and resets per-connection sent tracking across retries', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-1',
    voice: 'Zephyr',
  });

  // First connection opens and switches to sess-2, then drops before confirmation
  reconciler.beginConnection({ bootstrapActive: false });
  reconciler.confirmLiveReady({ sessionId: 'sess-1', voice: 'Zephyr' });
  reconciler.setDesiredSessionId('sess-2');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-2' },
  ]);

  // During LiveTransportSupervisor backoff window (socket closed), user switches multiple times
  reconciler.setDesiredSessionId('sess-3');
  reconciler.setDesiredSessionId('sess-4');
  reconciler.setDesiredVoice('Leda');
  reconciler.setDesiredVoice('Orus');
  assert.deepEqual(reconciler.reconcile({ socketOpen: false }), []);

  // Retry socket opens with coalesced latest desired values
  assert.deepEqual(reconciler.beginConnection({ bootstrapActive: false }), {
    sessionId: 'sess-4',
    voice: 'Orus',
  });
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Even if server connects to an older session on live.ready, reset per-connection tracking allows switch
  reconciler.confirmLiveReady({ sessionId: 'sess-1', voice: 'Zephyr' });
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-4' },
    { type: 'voice.switch', voice: 'Orus', announce: true },
  ]);
});

test('LiveControlStateReconciler accepts hub-anchored delegated task session.switched without looping', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-main',
    voice: 'Zephyr',
  });

  reconciler.beginConnection({ bootstrapActive: false });
  reconciler.confirmLiveReady({ sessionId: 'sess-main', voice: 'Zephyr' });

  // User focuses a delegated task desktop
  reconciler.setDesiredSessionId('sess-task-1');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-task-1' },
  ]);

  // Hub keeps Live Voice anchored on sess-main and responds with session.switched(sess-main)
  reconciler.confirmSessionSwitched('sess-main');
  assert.equal(reconciler.getSnapshot().confirmedSessionId, 'sess-main');

  // Reconciling again while still viewing sess-task-1 MUST NOT resend session.switch in a loop
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Focusing a different delegated task sends one switch for the new task
  reconciler.setDesiredSessionId('sess-task-2');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-task-2' },
  ]);
  reconciler.confirmSessionSwitched('sess-main');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Navigating back to sess-main must NOT emit a redundant session.switch (avoids destructive server reset)
  reconciler.setDesiredSessionId('sess-main');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Re-focusing sess-task-2 later is allowed once again
  reconciler.setDesiredSessionId('sess-task-2');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'session.switch', sessionId: 'sess-task-2' },
  ]);
});

test('LiveControlStateReconciler resolves live.output deliverable attribution by msg.sessionId -> confirmed -> desired', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-initial',
    voice: 'Zephyr',
  });

  // Before server confirmation, falls back to desired session
  assert.equal(reconciler.resolveDeliverableSessionId(undefined), 'sess-initial');
  assert.equal(reconciler.resolveDeliverableSessionId('  '), 'sess-initial');

  // Explicit msg.sessionId always wins
  assert.equal(reconciler.resolveDeliverableSessionId('sess-from-hub'), 'sess-from-hub');

  // After server confirmation (e.g. anchored on sess-main while viewing sess-task-1), confirmed wins over desired
  reconciler.beginConnection({ bootstrapActive: false });
  reconciler.confirmLiveReady({ sessionId: 'sess-main', voice: 'Zephyr' });
  reconciler.setDesiredSessionId('sess-task-1');
  assert.equal(reconciler.resolveDeliverableSessionId(undefined), 'sess-main');
  assert.equal(reconciler.resolveDeliverableSessionId('sess-explicit'), 'sess-explicit');

  // After full teardown (resetConnection), falls back to latest desired session
  reconciler.resetConnection();
  assert.equal(reconciler.resolveDeliverableSessionId(undefined), 'sess-task-1');
});

test('LiveControlStateReconciler syncs server-initiated voice changes without clobbering in-flight client voice switches', () => {
  const reconciler = new LiveControlStateReconciler({
    sessionId: 'sess-1',
    voice: 'Zephyr',
  });

  reconciler.beginConnection({ bootstrapActive: false });
  reconciler.confirmLiveReady({ sessionId: 'sess-1', voice: 'Zephyr' });

  // Server-initiated voice change (e.g. assistant voice tool) updates both confirmed and desired
  assert.equal(reconciler.confirmVoice('Fenrir', { serverInitiated: true }), true);
  assert.equal(reconciler.getSnapshot().desiredVoice, 'Fenrir');
  assert.equal(reconciler.getSnapshot().confirmedVoice, 'Fenrir');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), []);

  // Client switches to Charon, then switches to Aoede before Charon ack arrives
  reconciler.setDesiredVoice('Charon');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'voice.switch', voice: 'Charon', announce: true },
  ]);
  reconciler.setDesiredVoice('Aoede');

  // Stale ack for Charon arrives -> must NOT clobber Aoede
  assert.equal(reconciler.confirmVoice('Charon', { serverInitiated: true }), false);
  assert.equal(reconciler.getSnapshot().desiredVoice, 'Aoede');
  assert.deepEqual(reconciler.reconcile({ socketOpen: true }), [
    { type: 'voice.switch', voice: 'Aoede', announce: true },
  ]);
});

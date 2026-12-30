import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagedSessionStore } from '../src/session-store.js';

function parseSseData(frame: string): Record<string, unknown> {
  const dataLine = frame
    .split('\n')
    .find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `Expected data line in SSE frame: ${frame}`);
  return JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>;
}

test('ManagedSessionStore reuses prepared replay statements across filtered and unfiltered reconnect calls', () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  try {
    const s1 = store.createSession({ title: 'Session One' });
    const s2 = store.createSession({ title: 'Session Two' });

    for (let i = 0; i < 10; i += 1) {
      store.appendEvent({
        type: 'text.delta',
        sessionId: i % 2 === 0 ? s1.id : s2.id,
        turnId: 'turn_1',
        delta: `chunk-${i}`,
      });
    }

    let prepareCalls = 0;
    const origPrepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      prepareCalls += 1;
      return origPrepare(sql);
    }) as typeof store.db.prepare;

    try {
      const all1 = store.listEventsAfter(0);
      const s1Events = store.listEventsAfter(0, s1.id, 5);
      const framesAll = store.listEventFramesAfter(0, undefined, 20);
      const framesS2 = store.listEventFramesAfter(0, s2.id, 20, { namedEvents: true });

      assert.equal(prepareCalls, 0, 'Replay queries must reuse cached StatementSync instances');
      assert.ok(all1.length >= 10);
      assert.equal(s1Events.length, 5);
      assert.equal(framesAll.length, all1.length);
      assert.ok(framesS2.every((f) => f.sessionId === s2.id));
    } finally {
      store.db.prepare = origPrepare;
    }
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.listEventFramesAfter skips JSON.parse for up-to-date rows and matches listEventsAfter output', () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  try {
    const session = store.createSession({ title: 'Raw JSON Replay' });
    store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_raw',
      delta: 'Hello "world"\nline 2',
    });
    store.appendEvent({
      type: 'turn.completed',
      sessionId: session.id,
      turnId: 'turn_raw',
      stopReason: 'end_turn',
    });

    const expectedEvents = store.listEventsAfter(0, session.id);
    assert.ok(expectedEvents.length >= 2);

    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1;
      return origParse(...args);
    }) as typeof JSON.parse;

    let defaultFrames: ReturnType<ManagedSessionStore['listEventFramesAfter']>;
    let namedFrames: ReturnType<ManagedSessionStore['listEventFramesAfter']>;
    try {
      defaultFrames = store.listEventFramesAfter(0, session.id, 50);
      namedFrames = store.listEventFramesAfter(0, session.id, 50, { namedEvents: true });
    } finally {
      JSON.parse = origParse;
    }

    assert.equal(parseCalls, 0, 'Up-to-date replay rows without raw secrets must skip JSON.parse');
    assert.equal(defaultFrames.length, expectedEvents.length);
    assert.equal(namedFrames.length, expectedEvents.length);

    for (let i = 0; i < expectedEvents.length; i += 1) {
      const ev = expectedEvents[i]!;
      const df = defaultFrames[i]!;
      const nf = namedFrames[i]!;

      assert.equal(df.seq, ev.seq);
      assert.equal(df.sessionId, ev.sessionId);
      assert.equal(df.type, ev.type);
      assert.ok(df.frame.startsWith(`id: ${ev.seq}\ndata: `));
      assert.ok(df.frame.endsWith('\n\n'));
      assert.deepEqual(parseSseData(df.frame), ev);

      assert.ok(nf.frame.startsWith(`id: ${ev.seq}\nevent: ${ev.type}\ndata: `));
      assert.deepEqual(parseSseData(nf.frame), ev);
    }
  } finally {
    store.close();
  }
});

test('ManagedSessionStore.listEventFramesAfter scrubs legacy redaction_version rows and newly added raw secrets', () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  try {
    const session = store.createSession({ title: 'Secret Redaction Replay' });

    // 1. Insert a legacy row (redaction_version = 0) containing a secret pattern
    const legacySecret = 'sk-proj-legacy1234567890abcdefghijklmnop';
    store.db
      .prepare(
        `INSERT INTO managed_events (session_id, type, payload_json, timestamp, redaction_version)
         VALUES (?, ?, ?, ?, 0)`,
      )
      .run(
        session.id,
        'text.delta',
        JSON.stringify({ turnId: 't_legacy', delta: `token=${legacySecret}` }),
        Date.now(),
      );

    // 2. Append a current-version row containing a custom secret before registering it in provider_credentials
    const dynamicRawSecret = 'hi0_custom_secret_token_9876543210_xyz';
    store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't_current',
      delta: `secret=${dynamicRawSecret}`,
    });
    store.updateProviderConfig({ activeProvider: 'openai', apiKey: dynamicRawSecret });

    const frames = store.listEventFramesAfter(0, session.id, 50);
    const legacyFrame = frames.find((f) => f.frame.includes('t_legacy'));
    const currentFrame = frames.find((f) => f.frame.includes('t_current'));

    assert.ok(legacyFrame, 'Expected legacy event frame');
    assert.ok(currentFrame, 'Expected current-version event frame');
    assert.equal(legacyFrame.frame.includes(legacySecret), false, 'Legacy secret must be scrubbed');
    assert.equal(
      currentFrame.frame.includes(dynamicRawSecret),
      false,
      'Active raw secret must be scrubbed on up-to-date rows',
    );
    assert.equal(parseSseData(currentFrame.frame).delta, 'secret=[REDACTED]');
  } finally {
    store.close();
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampVolume,
  computeEffectiveDesktopAudioGain,
  DesktopAudioPlayer,
  HI0_AUDIO_CHANNEL_DESKTOP,
  HI0_AUDIO_CODEC_OPUS,
  HI0_AUDIO_FLAG_SILENCE,
  loadDesktopAudioPrefs,
  parseHi0AudioFrame,
  saveDesktopAudioPrefs,
} from '../src/lib/desktop-audio-player';

test('parseHi0AudioFrame decodes valid HI0A v1 Opus packets and rejects malformed input', () => {
  const buf = new ArrayBuffer(20);
  const view = new DataView(buf);
  view.setUint32(0, 0x48493041, false); // HI0A
  view.setUint8(4, 1); // version
  view.setUint8(5, HI0_AUDIO_CHANNEL_DESKTOP);
  view.setUint8(6, HI0_AUDIO_CODEC_OPUS);
  view.setUint8(7, HI0_AUDIO_FLAG_SILENCE);
  view.setUint32(8, 77, false); // seq
  view.setUint32(12, 1540, false); // timestampMs
  new Uint8Array(buf, 16).set([0x11, 0x22, 0x33, 0x44]);

  const parsed = parseHi0AudioFrame(buf);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.channel, HI0_AUDIO_CHANNEL_DESKTOP);
  assert.equal(parsed.codec, HI0_AUDIO_CODEC_OPUS);
  assert.equal(parsed.flags, HI0_AUDIO_FLAG_SILENCE);
  assert.equal(parsed.seq, 77);
  assert.equal(parsed.timestampMs, 1540);
  assert.deepEqual(Array.from(parsed.payload), [0x11, 0x22, 0x33, 0x44]);

  // Too short
  assert.equal(parseHi0AudioFrame(new Uint8Array(8)), null);

  // Bad magic
  view.setUint32(0, 0xdeadbeef, false);
  assert.equal(parseHi0AudioFrame(buf), null);
});

test('computeEffectiveDesktopAudioGain handles mute, volume clamping, and Spirit Orb ducking', () => {
  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(-0.2), 0);

  // Normal playback
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: false, ducked: false }),
    0.7,
  );
  // Muted overrides volume
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: true, ducked: false }),
    0,
  );
  // Spirit Orb active ducks to 0 by default (echo gating)
  assert.equal(
    computeEffectiveDesktopAudioGain({ volume: 0.7, muted: false, ducked: true }),
    0,
  );
  // Optional non-zero duck ratio
  assert.ok(
    Math.abs(
      computeEffectiveDesktopAudioGain({
        volume: 0.8,
        muted: false,
        ducked: true,
        duckRatio: 0.15,
      }) - 0.12,
    ) < 1e-6,
  );
});

test('loadDesktopAudioPrefs and saveDesktopAudioPrefs persist volume and mute for the session', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  assert.deepEqual(loadDesktopAudioPrefs(mockStorage), { volume: 0.85, muted: false });

  saveDesktopAudioPrefs({ volume: 0.42, muted: true }, mockStorage);
  assert.deepEqual(loadDesktopAudioPrefs(mockStorage), { volume: 0.42, muted: true });
});

test('DesktopAudioPlayer toggles mute, adjusts volume, and ducks/restores on Spirit Orb voice', () => {
  const states: Array<{ volume: number; muted: boolean; ducked: boolean }> = [];
  const player = new DesktopAudioPlayer({
    onStateChange: (s) => {
      states.push({ volume: s.volume, muted: s.muted, ducked: s.ducked });
    },
  });

  try {
    player.setVolume(0.6);
    assert.equal(player.getState().volume, 0.6);
    assert.equal(player.getState().muted, false);

    // Spirit Orb voice activates -> ducked becomes true while user volume is preserved
    player.setDucked(true);
    assert.equal(player.getState().ducked, true);
    assert.equal(player.getState().volume, 0.6);

    // Spirit Orb voice ends -> ducked becomes false and prior volume is restored
    player.setDucked(false);
    assert.equal(player.getState().ducked, false);
    assert.equal(player.getState().volume, 0.6);

    // Mute toggle + adjusting volume unmutes
    player.toggleMute();
    assert.equal(player.getState().muted, true);
    player.setVolume(0.5);
    assert.equal(player.getState().muted, false);
    assert.equal(player.getState().volume, 0.5);
    assert.ok(states.length >= 5);
  } finally {
    player.dispose();
  }
});

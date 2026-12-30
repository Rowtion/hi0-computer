import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isLeadingZeroPcmChunk } from '../src/managed-agent/live-audio-output';
import {
  DEFAULT_LIVE_VOICE_MODEL,
  readPersistedExperimentalDuplexEnabled,
  resolvePreferredLiveVoiceModel,
  writePersistedExperimentalDuplexEnabled,
} from '../src/managed-agent/live-voice-preferences';

(globalThis as { React?: unknown }).React = React;
const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

test('live-voice-preferences defaults to gemini-live-duplex-1 and allows explicit opt-out to gemini-live-1', () => {
  const store = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  });

  try {
    assert.equal(DEFAULT_LIVE_VOICE_MODEL, 'gemini-live-duplex-1');
    store.set('hi0.liveVoice.model.v1', 'gemini-live-duplex-1');
    assert.equal(readPersistedExperimentalDuplexEnabled(), true);
    assert.equal(resolvePreferredLiveVoiceModel(), 'gemini-live-duplex-1');
    assert.equal(store.has('hi0.liveVoice.model.v1'), false, 'Legacy key must be migrated away');

    writePersistedExperimentalDuplexEnabled(false);
    assert.equal(readPersistedExperimentalDuplexEnabled(), false);
    assert.equal(resolvePreferredLiveVoiceModel(), 'gemini-live-1');

    writePersistedExperimentalDuplexEnabled(true);
    assert.equal(readPersistedExperimentalDuplexEnabled(), true);
    assert.equal(resolvePreferredLiveVoiceModel(), 'gemini-live-duplex-1');
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
  }
});

test('isLeadingZeroPcmChunk drops <= 4-byte / <= 2-sample all-zero PCM headers and keeps real audio', () => {
  assert.equal(isLeadingZeroPcmChunk(new Uint8Array([0, 0])), true);
  assert.equal(isLeadingZeroPcmChunk(new Uint8Array([0, 0, 0, 0])), true);
  assert.equal(isLeadingZeroPcmChunk(new Int16Array([0, 0])), true);
  assert.equal(isLeadingZeroPcmChunk(new Float32Array([0, 0])), true);
  assert.equal(isLeadingZeroPcmChunk(new ArrayBuffer(4)), true);

  assert.equal(isLeadingZeroPcmChunk(new Uint8Array([0, 1, 0, 0])), false);
  assert.equal(isLeadingZeroPcmChunk(new Float32Array([0.05, 0])), false);
  assert.equal(isLeadingZeroPcmChunk(new Uint8Array(64)), false);
  assert.equal(isLeadingZeroPcmChunk(new Float32Array(240)), false);
});

test('VoiceAndOrbSettingsSection hides gemini-live-duplex-1 inside a collapsed Developer/Experimental disclosure', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  await setLocale('en');
  await loadI18nNamespace('settings', 'en');
  const { VoiceAndOrbSettingsSection } = await import(
    '../src/settings/VoiceAndOrbSettingsSection'
  );
  const html = renderToStaticMarkup(React.createElement(VoiceAndOrbSettingsSection));
  assert.match(html, /data-section="voice-developer-experimental"/);
  assert.match(html, /<details[^>]*data-section="voice-developer-experimental"/);
  assert.doesNotMatch(
    html,
    /<details[^>]*\bopen\b[^>]*data-section="voice-developer-experimental"/,
  );
  assert.match(html, /data-setting-row="experimental-duplex-engine"/);
  assert.match(html, /gemini-live-duplex-1/);
  assert.doesNotMatch(html, /data-notice="voice-engine-reconnect"/);
});

test('VoiceAndOrbSettingsSection renders inline reconnect notice when active call engine differs from preferredModel', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  const {
    publishLiveVoiceSessionState,
    requestLiveVoiceReconnect,
    resetLiveVoiceSessionState,
  } = await import('../src/managed-agent/live-voice-preferences');
  const { VoiceAndOrbSettingsSection } = await import(
    '../src/settings/VoiceAndOrbSettingsSection'
  );

  const store = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  });

  try {
    await setLocale('en');
    await loadI18nNamespace('settings', 'en');
    await loadI18nNamespace('settings', 'zh-Hans');

    // User toggled Full-Duplex OFF (preferred = gemini-live-1) while active call is still on gemini-live-duplex-1
    writePersistedExperimentalDuplexEnabled(false);
    const reconnectCalls: Array<string | undefined> = [];
    publishLiveVoiceSessionState({
      active: true,
      status: 'listening',
      activeModel: 'gemini-live-duplex-1',
      reconnect: async (model) => {
        reconnectCalls.push(model);
        publishLiveVoiceSessionState({
          active: true,
          status: 'listening',
          activeModel: model ?? 'gemini-live-1',
        });
      },
    });

    const mismatchEnHtml = renderToStaticMarkup(React.createElement(VoiceAndOrbSettingsSection));
    assert.match(mismatchEnHtml, /data-notice="voice-engine-reconnect"/);
    assert.match(mismatchEnHtml, /Active call is still using gemini-live-duplex-1/);
    assert.match(mismatchEnHtml, /Reconnect to apply/);
    assert.match(mismatchEnHtml, /data-action="reconnect-live-voice"/);

    await setLocale('zh-Hans');
    const mismatchZhHtml = renderToStaticMarkup(React.createElement(VoiceAndOrbSettingsSection));
    assert.match(mismatchZhHtml, /data-notice="voice-engine-reconnect"/);
    assert.match(mismatchZhHtml, /重新连接以生效/);

    // Triggering reconnect updates activeModel to preferredModel and clears the notice
    const invoked = await requestLiveVoiceReconnect('gemini-live-1');
    assert.equal(invoked, true);
    assert.deepEqual(reconnectCalls, ['gemini-live-1']);

    await setLocale('en');
    const syncedHtml = renderToStaticMarkup(React.createElement(VoiceAndOrbSettingsSection));
    assert.doesNotMatch(syncedHtml, /data-notice="voice-engine-reconnect"/);
  } finally {
    resetLiveVoiceSessionState();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
    await setLocale('en');
  }
});

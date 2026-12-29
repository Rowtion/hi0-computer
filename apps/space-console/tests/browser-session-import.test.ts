import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BROWSER_SESSION_TTL_SECONDS,
  formatSessionExpiryRemaining,
  MAX_CLIENT_SESSION_BUNDLE_BYTES,
  parseStorageStateBundle,
} from '../src/settings/browser-session-helpers';

test('parseStorageStateBundle extracts deduplicated normalized domains from cookies and origins', () => {
  const raw = JSON.stringify({
    cookies: [
      { name: 'a', value: '1', domain: '.github.com' },
      { name: 'b', value: '2', domain: 'linear.app' },
      { name: 'c', value: '3', domain: 'localhost' },
    ],
    origins: [
      { origin: 'https://github.com', localStorage: [{ name: 'k', value: 'v' }] },
      { origin: 'https://notion.so', sessionStorage: [{ name: 's', value: '1' }] },
    ],
  });
  const res = parseStorageStateBundle(raw);
  assert.equal(res.ok, true);
  assert.deepEqual(res.bundle.domains, ['github.com', 'linear.app', 'notion.so']);
  assert.equal(res.bundle.cookieCount, 3);
  assert.equal(res.bundle.originCount, 2);
});

test('parseStorageStateBundle rejects malformed JSON, oversized payloads, and empty bundles', () => {
  const bad = parseStorageStateBundle('{broken');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid_json');

  const empty = parseStorageStateBundle(JSON.stringify({ cookies: [], origins: [] }));
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'no_domains');

  const big = parseStorageStateBundle('a'.repeat(MAX_CLIENT_SESSION_BUNDLE_BYTES + 10));
  assert.equal(big.ok, false);
  assert.equal(big.code, 'too_large');
});

test('formatSessionExpiryRemaining formats manual, expired, minutes, hours, and days cleanly', () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.deepEqual(formatSessionExpiryRemaining(null, now), { kind: 'manual' });
  assert.deepEqual(formatSessionExpiryRemaining(new Date(now - 1000).toISOString(), now), {
    kind: 'expired',
  });
  assert.deepEqual(formatSessionExpiryRemaining(new Date(now + 30_000).toISOString(), now), {
    kind: 'remaining',
    text: '<1m',
  });
  assert.deepEqual(formatSessionExpiryRemaining(new Date(now + 45 * 60_000).toISOString(), now), {
    kind: 'remaining',
    text: '45m',
  });
  assert.deepEqual(
    formatSessionExpiryRemaining(new Date(now + (23 * 60 + 40) * 60_000).toISOString(), now),
    { kind: 'remaining', text: '23h 40m' },
  );
  assert.deepEqual(
    formatSessionExpiryRemaining(new Date(now + (6 * 24 + 5) * 3600_000).toISOString(), now),
    { kind: 'remaining', text: '6d 5h' },
  );
  assert.equal(BROWSER_SESSION_TTL_SECONDS['1h'], 3600);
  assert.equal(BROWSER_SESSION_TTL_SECONDS['24h'], 86400);
  assert.equal(BROWSER_SESSION_TTL_SECONDS['7d'], 604800);
  assert.equal(BROWSER_SESSION_TTL_SECONDS.manual, null);
});

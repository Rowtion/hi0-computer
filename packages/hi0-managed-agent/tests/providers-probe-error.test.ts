import assert from 'node:assert/strict';
import test from 'node:test';
import { mapHttpProbeError } from '../src/providers.js';

test('mapHttpProbeError classifies HTTP 400 API_KEY_INVALID as invalid-key error', () => {
  const googleErrorBody = JSON.stringify({
    error: {
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'API_KEY_INVALID',
          domain: 'googleapis.com',
        },
      ],
    },
  });

  const msg = mapHttpProbeError(400, googleErrorBody);
  assert.match(msg, /^Invalid API key or unauthorized access \(HTTP 400\):/);
  assert.match(msg, /API key not valid/);
});

test('mapHttpProbeError scrubs raw API keys from JSON and plain-text probe errors', () => {
  const googleKey = 'AIzaSyD-1234567890abcdefghij123456789';
  const bodyWithGoogleKey = JSON.stringify({
    error: {
      code: 400,
      message: `API_KEY_INVALID for key ${googleKey}`,
    },
  });

  const msg = mapHttpProbeError(400, bodyWithGoogleKey, googleKey);
  assert.match(msg, /^Invalid API key or unauthorized access \(HTTP 400\):/);
  assert.equal(msg.includes(googleKey), false);
  assert.match(msg, /\[redacted\]/);

  const customMalformedKey = 'bad-gemini-key-secret-9876';
  const plainBody = `Rejected invalid api key ${customMalformedKey} on upstream`;
  const plainMsg = mapHttpProbeError(400, plainBody, customMalformedKey);
  assert.match(plainMsg, /^Invalid API key or unauthorized access \(HTTP 400\):/);
  assert.equal(plainMsg.includes(customMalformedKey), false);
  assert.match(plainMsg, /\[redacted\]/);
});

test('mapHttpProbeError preserves generic 400, 401/403, 402, and 429 mappings with secret redaction', () => {
  assert.match(
    mapHttpProbeError(400, JSON.stringify({ error: { message: 'Unsupported model parameter' } })),
    /^Provider returned HTTP 400: Unsupported model parameter$/,
  );
  assert.match(
    mapHttpProbeError(401, 'Unauthorized sk-proj-abcdefghijklmnopqrstuvwxyz123456'),
    /^Invalid API key or unauthorized access \(HTTP 401\): Unauthorized \[redacted\]$/,
  );
  assert.match(
    mapHttpProbeError(402, ''),
    /^Insufficient account balance or quota \(HTTP 402\)\.$/,
  );
  assert.match(
    mapHttpProbeError(429, 'rate limit'),
    /^Rate limited by provider \(HTTP 429\)\./,
  );
});

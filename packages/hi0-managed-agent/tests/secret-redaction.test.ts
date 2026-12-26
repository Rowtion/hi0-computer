import assert from 'node:assert/strict';
import test from 'node:test';
import { maskApiKey } from '../src/providers.js';
import {
  REDACTED_VALUE,
  maskSecretToken,
  redactSecretText,
  redactSecrets,
  redactStructuredValue,
} from '../src/secret-redaction.js';

test('redactSecretText scrubs unified secret formats and remains idempotent across custom placeholders', () => {
  const sample = [
    'Normal log: count=42, revenue=$12,500',
    'OpenRouter: sk-or-v1-abcdefghijklmnopqrstuvwxyz123456',
    'Vercel: vck_abcdefghijklmnopqrstuvwxyz123456',
    'OpenAI: sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'Anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
    'GitHub: ghp_1234567890abcdefghij1234567890abcd and github_pat_1234567890_abcdefghij1234',
    'Google: AIzaSyD-1234567890abcdefghij123456789',
    'Slack: xoxb-12345678901-1234567890123-abcdef123456 and xapp-1-A0123456789-1234567890123-abcdef0123456789',
    'Telegram URL: https://api.telegram.org/bot123456789:AAHfakeTelegramTokenValue1234567890/getMe',
    'Telegram standalone: 987654321:AAHstandaloneTelegramToken1234567890',
    'AWS: AKIA1234567890ABCDEF and ASIA1234567890ABCDEF',
    'URL creds: https://deploy:s3cr3tP4ss!@git.example.com/org/repo.git',
    'CLI flags: --password=mySecretPass --token "cliTokenValue123" --api-key apiKeyFlagVal999 --access-token tok_flag_val_999',
    'Env: CUSTOM_TOKEN=my_custom_env_token_val',
    '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIExamplePrivateKeyMaterial\n-----END EC PRIVATE KEY-----',
  ].join('\n');

  const out = redactSecretText(sample);
  assert.match(out, /Normal log: count=42, revenue=\$12,500/);
  assert.doesNotMatch(out, /sk-or-v1-abcdef/);
  assert.doesNotMatch(out, /vck_abcdef/);
  assert.doesNotMatch(out, /sk-proj-abcdef/);
  assert.doesNotMatch(out, /sk-ant-api03-abcdef/);
  assert.doesNotMatch(out, /ghp_1234567890/);
  assert.doesNotMatch(out, /github_pat_1234567890/);
  assert.doesNotMatch(out, /AIzaSyD-/);
  assert.doesNotMatch(out, /xoxb-12345678901/);
  assert.doesNotMatch(out, /xapp-1-A0123456789/);
  assert.doesNotMatch(out, /AAHfakeTelegramTokenValue1234567890/);
  assert.doesNotMatch(out, /AAHstandaloneTelegramToken1234567890/);
  assert.doesNotMatch(out, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /ASIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /s3cr3tP4ss!/);
  assert.doesNotMatch(out, /mySecretPass/);
  assert.doesNotMatch(out, /cliTokenValue123/);
  assert.doesNotMatch(out, /apiKeyFlagVal999/);
  assert.doesNotMatch(out, /tok_flag_val_999/);
  assert.doesNotMatch(out, /my_custom_env_token_val/);
  assert.doesNotMatch(out, /MHcCAQEEIExamplePrivateKeyMaterial/);

  assert.match(out, /https:\/\/deploy:\[redacted\]@git\.example\.com/);
  assert.match(out, /\[redacted-private-key\]/);
  assert.equal(redactSecretText(out), out, 'default redactSecretText must be idempotent');

  // Custom placeholders (including `$` characters) remain idempotent
  const customOut = redactSecretText(sample, {
    placeholder: '<$MASKED$>',
    privateKeyPlaceholder: '<$PK$>',
  });
  assert.ok(customOut.includes('<$MASKED$>'));
  assert.ok(customOut.includes('<$PK$>'));
  assert.equal(
    redactSecretText(customOut, { placeholder: '<$MASKED$>', privateKeyPlaceholder: '<$PK$>' }),
    customOut,
    'custom placeholder redactSecretText must be idempotent',
  );
});

test('redactSecrets delegates to redactSecretText with [REDACTED] markers and full coverage', () => {
  const input = [
    'PEM:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
    'AWS: AKIA1234567890ABCDEF / ASIA1234567890ABCDEF',
    'Telegram: https://api.telegram.org/bot123456789:AAHfakeTelegramTokenValue1234567890/sendMessage',
    'Slack app: xapp-1-A0123456789-1234567890123-abcdef0123456789',
    'Vercel: vck_abcdefghijklmnopqrstuvwxyz123456',
    'OpenRouter: sk-or-v1-abcdefghijklmnopqrstuvwxyz123456',
    'CLI: --secret myCliSecretValue',
    'URL: https://alice:superSecretPass@example.com/api',
  ].join('\n');

  const out = redactSecrets(input);
  assert.doesNotMatch(out, /MIIEowIBAAKCAQEAtest/);
  assert.doesNotMatch(out, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /ASIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /AAHfakeTelegramTokenValue1234567890/);
  assert.doesNotMatch(out, /xapp-1-A0123456789/);
  assert.doesNotMatch(out, /vck_abcdef/);
  assert.doesNotMatch(out, /sk-or-v1-abcdef/);
  assert.doesNotMatch(out, /myCliSecretValue/);
  assert.doesNotMatch(out, /superSecretPass/);
  assert.ok(out.includes('[REDACTED]'));
  assert.ok(out.includes('[REDACTED]@'));
  assert.equal(out.includes('[redacted-private-key]'), false);
  assert.equal(redactSecrets(out), out, 'redactSecrets must be idempotent');
});

test('redactStructuredValue supports depth limits, overflow markers, caps, truncation, sensitive keys, skipKeys, and custom scrubString', () => {
  // 1. Depth passthrough vs custom depthExceededValue
  const nested = { a: { b: { c: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456' } } };
  const passthrough = redactStructuredValue(nested, { maxDepth: 1 });
  assert.equal(
    (passthrough as { a: { b: { c: string } } }).a.b.c,
    'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  );

  const truncated = redactStructuredValue(nested, {
    maxDepth: 1,
    depthExceededValue: '[truncated]',
  });
  assert.deepEqual(truncated, { a: { b: '[truncated]' } });

  // 2. Collection caps, string truncation, sensitiveKeyPattern, omitUndefinedObjectValues, stringifyUnknownPrimitives
  const preview = redactStructuredValue(
    {
      apiToken: 'plain-value-under-sensitive-key',
      keepMe: 'x'.repeat(30),
      droppedUndef: undefined,
      items: [1, 2, 3, 4],
      extra1: 'a',
      extra2: 'b',
    },
    {
      maxArrayLength: 2,
      maxObjectKeys: 5,
      maxStringLength: 10,
      sensitiveKeyPattern: /secret|token|password/i,
      sensitiveKeyPlaceholder: REDACTED_VALUE,
      omitUndefinedObjectValues: true,
      stringifyUnknownPrimitives: true,
    },
  ) as Record<string, unknown>;

  assert.equal(preview.apiToken, REDACTED_VALUE);
  assert.equal(preview.keepMe, 'xxxxxxx...');
  assert.equal('droppedUndef' in preview, false);
  assert.deepEqual(preview.items, [1, 2]);
  assert.equal('extra2' in preview, false);
  assert.equal(
    redactStructuredValue(Symbol('s'), { stringifyUnknownPrimitives: true }),
    'Symbol(s)',
  );

  // 3. skipKeys & custom scrubString
  const structural = redactStructuredValue(
    {
      id: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      note: 'contains LITERAL_KEY_123456 and sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      list: ['LITERAL_KEY_123456'],
    },
    {
      skipKeys: new Set(['id']),
      scrubString: (text) => redactSecretText(text).replaceAll('LITERAL_KEY_123456', '[CUSTOM]'),
    },
  );
  assert.equal(structural.id, 'sk-proj-abcdefghijklmnopqrstuvwxyz123456');
  assert.equal(structural.note, 'contains [CUSTOM] and [redacted]');
  assert.deepEqual(structural.list, ['[CUSTOM]']);
});

test('maskSecretToken and maskApiKey handle empty, short, boundary, and custom masking options', () => {
  assert.equal(maskSecretToken(undefined), undefined);
  assert.equal(maskSecretToken(null), undefined);
  assert.equal(maskSecretToken('   '), undefined);
  assert.equal(maskSecretToken('1234567890'), '••••••••');
  assert.equal(maskSecretToken('12345678901'), '1234••••8901');

  assert.equal(maskApiKey(undefined), undefined);
  assert.equal(maskApiKey(''), undefined);
  assert.equal(maskApiKey('  shortkey  '), '••••••••');
  assert.equal(maskApiKey('sk-proj-1234567890abcd'), 'sk-p••••abcd');

  // Custom callback shortFallback and emptyValue (maskSecretKey profile)
  const maskKeyOpts = {
    prefixLength: 4,
    suffixLength: 4,
    minRevealLength: 9,
    mask: '••••',
    emptyValue: '',
    shortFallback: (trimmed: string) => `${trimmed.slice(0, 2)}••••`,
  };
  assert.equal(maskSecretToken('   ', maskKeyOpts), '');
  assert.equal(maskSecretToken('12345678', maskKeyOpts), '12••••');
  assert.equal(maskSecretToken('123456789', maskKeyOpts), '1234••••6789');

  // Custom trim=false, prefixLength=10, mask='…' (maskUserToken profile)
  const maskTokenOpts = {
    prefixLength: 10,
    suffixLength: 4,
    minRevealLength: 12,
    mask: '…',
    trim: false,
    emptyValue: 'hi0_u_••••',
    shortFallback: 'hi0_u_••••',
  };
  assert.equal(maskSecretToken('', maskTokenOpts), 'hi0_u_••••');
  assert.equal(maskSecretToken('hi0_u_12345', maskTokenOpts), 'hi0_u_••••');
  assert.equal(maskSecretToken('hi0_u_1234567890abcdef', maskTokenOpts), 'hi0_u_1234…cdef');
});

test('redactSecretText pre-filter preserves full 20-rule coverage, 12-char boundaries, and plain-text passthrough', () => {
  // All 20 secret shapes must pass the pre-filter and redact cleanly
  const cases: Array<{ label: string; input: string; mustNotContain: string }> = [
    {
      label: '1. PEM private key',
      input: '-----BEGIN PRIVATE KEY-----\nABC123secretBody\n-----END PRIVATE KEY-----',
      mustNotContain: 'ABC123secretBody',
    },
    {
      label: '2a. Authorization header (space separator, Basic)',
      input: 'authorization Basic dXNlcjpwYXNz',
      mustNotContain: 'dXNlcjpwYXNz',
    },
    {
      label: '2b. Authorization header (colon separator, Token)',
      input: 'Authorization: Token mySecretAuthTok99',
      mustNotContain: 'mySecretAuthTok99',
    },
    {
      label: '3. Standalone Bearer token (mixed case)',
      input: 'bearer abcdef1234567890',
      mustNotContain: 'abcdef1234567890',
    },
    {
      label: '4. Raw 3-part JWT',
      input: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6y',
      mustNotContain: 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6y',
    },
    {
      label: '5. sk- secret key',
      input: 'sk-1234567890abcdef',
      mustNotContain: 'sk-1234567890abcdef',
    },
    {
      label: '6. Vercel vck_ token',
      input: 'vck_1234567890abcdef',
      mustNotContain: 'vck_1234567890abcdef',
    },
    {
      label: '7a. GitHub classic token',
      input: 'gho_1234567890abcdefghij',
      mustNotContain: 'gho_1234567890abcdefghij',
    },
    {
      label: '7b. GitHub fine-grained PAT',
      input: 'github_pat_1234567890abcdefghij',
      mustNotContain: 'github_pat_1234567890abcdefghij',
    },
    {
      label: '8. Google API key',
      input: 'AIza1234567890abcdefghij',
      mustNotContain: 'AIza1234567890abcdefghij',
    },
    {
      label: '9a. Slack bot token',
      input: 'xoxp-1234567890',
      mustNotContain: 'xoxp-1234567890',
    },
    {
      label: '9b. Slack app token',
      input: 'xapp-1234567890',
      mustNotContain: 'xapp-1234567890',
    },
    {
      label: '10. Telegram URL token',
      input: 'https://api.telegram.org/bot12345:abcdefghijklmnopqrst/getMe',
      mustNotContain: 'abcdefghijklmnopqrst',
    },
    {
      label: '11. Telegram standalone AA token',
      input: '12345:AAabcdefghijklmnopqrstuv',
      mustNotContain: 'AAabcdefghijklmnopqrstuv',
    },
    {
      label: '12. Telegram standalone 7-digit:32-char token',
      input: '1234567:abcdefghijklmnopqrstuvwxyz123456',
      mustNotContain: 'abcdefghijklmnopqrstuvwxyz123456',
    },
    {
      label: '13a. AWS AKIA key',
      input: 'AKIA1234567890ABCDEF',
      mustNotContain: 'AKIA1234567890ABCDEF',
    },
    {
      label: '13b. AWS ASIA key',
      input: 'ASIA1234567890ABCDEF',
      mustNotContain: 'ASIA1234567890ABCDEF',
    },
    {
      label: '14. URL basic auth',
      input: 'http://a:1234@example.com/path',
      mustNotContain: '1234@',
    },
    {
      label: '15. CLI flag (--token)',
      input: '--token 1234',
      mustNotContain: '1234',
    },
    {
      label: '16. High-confidence env assignment',
      input: 'MYSQL_PWD=123456',
      mustNotContain: '123456',
    },
    {
      label: '17. Generic secret assignment',
      input: 'passwd:123456',
      mustNotContain: '123456',
    },
    {
      label: '18. Uppercase/generic TOKEN assignment',
      input: 'token=123456',
      mustNotContain: '123456',
    },
    {
      label: '19. Hub session cookie',
      input: 'Cookie: hi0_session=12345678',
      mustNotContain: '12345678',
    },
    {
      label: '20a. Google OAuth ya29 token',
      input: 'ya29.1234567890abcdef',
      mustNotContain: 'ya29.1234567890abcdef',
    },
    {
      label: '20b. Google OAuth 1// refresh token',
      input: '1//1234567890abcdefghijklmn',
      mustNotContain: '1//1234567890abcdefghijklmn',
    },
  ];

  for (const c of cases) {
    const out = redactSecretText(c.input);
    assert.equal(
      out.includes(c.mustNotContain),
      false,
      `${c.label}: expected "${c.mustNotContain}" to be redacted in "${out}"`,
    );
    assert.equal(redactSecretText(out), out, `${c.label}: must remain idempotent`);
  }

  // Exact 11-char vs 12-char boundary cases
  assert.equal(redactSecretText('--token 123'), '--token 123');
  assert.equal(redactSecretText('--token 1234'), '--token [redacted]');
  assert.equal(redactSecretText('token=12345'), 'token=12345');
  assert.equal(redactSecretText('token=123456'), 'token=[redacted]');
  assert.equal(redactSecretText('token:123456'), 'token:[redacted]');

  // Plain tokens without secret triggers pass through unchanged
  const plainTokens = [
    '',
    'Hello ',
    'world',
    'This is a completely normal streamed assistant response with no credentials.',
    'The quick brown fox jumps over the lazy dog 1234567890 times.',
  ];
  for (const plain of plainTokens) {
    assert.equal(redactSecretText(plain), plain);
    assert.equal(redactSecrets(plain), plain);
  }
});

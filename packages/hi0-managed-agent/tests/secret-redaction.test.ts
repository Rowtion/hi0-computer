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

test('redactSecretText fast-path preserves <12-char inputs, redacts 12-char boundaries, and covers all rule families', () => {
  // Inputs shorter than 12 characters return unchanged via fast path
  for (const shortInput of ['', 'hello', 'token=12345', '--token=123', 'sk-12345678']) {
    assert.equal(shortInput.length < 12, true);
    assert.equal(redactSecretText(shortInput), shortInput);
  }

  // Plain text >= 12 characters without candidate markers returns unchanged
  const plain = 'Building the quarterly roadmap summary for Q4 review';
  assert.equal(redactSecretText(plain), plain);

  // Exact 12-character boundary matches MUST still be redacted
  assert.equal(redactSecretText('--token=1234'), '--token=[redacted]');
  assert.equal(redactSecretText('token=123456'), 'token=[redacted]');

  // Verify every specialized rule family passes the pre-filter regex
  const specializedCases: Array<[string, string]> = [
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['Bearer abcdefghijkl1234', 'abcdefghijkl1234'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123456789', 'eyJhbGciOiJIUzI1NiJ9'],
    ['1234567:abcdefghijklmnopqrstuvwxyz123456', 'abcdefghijklmnopqrstuvwxyz123456'],
    ['HI0_VAULT_MASTER_KEY=super_master_vault_secret_val', 'super_master_vault_secret_val'],
    ['MYSQL_PWD=my_mysql_secret_pwd', 'my_mysql_secret_pwd'],
    ['Cookie: hi0_session=sessCookieVal12345; Path=/', 'sessCookieVal12345'],
    ['Google OAuth: ya29.a0AfH6SMBx1234567890abcdef', 'ya29.a0AfH6SMBx1234567890abcdef'],
    ['Refresh: 1//0g1234567890abcdefghijklmnopqrstuvwxyz', '1//0g1234567890abcdefghijklmnopqrstuvwxyz'],
  ];
  for (const [input, secretFragment] of specializedCases) {
    const out = redactSecretText(input);
    assert.equal(
      out.includes(secretFragment),
      false,
      `Expected fragment "${secretFragment}" to be redacted in: ${input}`,
    );
    assert.ok(out.includes(REDACTED_VALUE));
  }
});


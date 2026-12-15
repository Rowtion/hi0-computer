import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_MCP_TOOL_NAMES,
  CODE_MODE_TOOL_NAMES,
  HubClientCommandSchema,
  MCP_TOOL_NAMES,
  TakeoverKindSchema,
  formatNodeRef,
  parseNodeRef,
  type ErrorCode,
} from '../src/index.ts';

test('MCP_TOOL_NAMES, CODE_MODE_TOOL_NAMES, and ALL_MCP_TOOL_NAMES satisfy set and ordering invariants', () => {
  assert.equal(MCP_TOOL_NAMES.length, 12);
  assert.deepEqual([...MCP_TOOL_NAMES], [
    'app_list',
    'app_launch',
    'app_window',
    'ui_observe',
    'ui_act',
    'ui_pointer',
    'ui_type',
    'ui_screenshot',
    'ui_wait',
    'shell_exec',
    'workspace_files',
    'human_takeover',
  ]);

  assert.equal(CODE_MODE_TOOL_NAMES.length, 4);
  assert.deepEqual([...CODE_MODE_TOOL_NAMES], [
    'hi0_search',
    'hi0_execute',
    'hi0_screenshot',
    'human_takeover',
  ]);

  assert.equal(new Set(MCP_TOOL_NAMES).size, MCP_TOOL_NAMES.length);
  assert.equal(new Set(CODE_MODE_TOOL_NAMES).size, CODE_MODE_TOOL_NAMES.length);
  assert.equal(new Set(ALL_MCP_TOOL_NAMES).size, ALL_MCP_TOOL_NAMES.length);

  const overlap = CODE_MODE_TOOL_NAMES.filter((name) =>
    (MCP_TOOL_NAMES as readonly string[]).includes(name),
  );
  assert.deepEqual(overlap, ['human_takeover']);

  const expectedUnion = new Set<string>([...MCP_TOOL_NAMES, ...CODE_MODE_TOOL_NAMES]);
  assert.equal(ALL_MCP_TOOL_NAMES.length, 15);
  assert.deepEqual(new Set<string>(ALL_MCP_TOOL_NAMES), expectedUnion);
});

test('TakeoverKindSchema aligns to all 6 canonical values including payment and other', () => {
  for (const kind of ['login', '2fa', 'captcha', 'payment', 'review', 'other']) {
    assert.equal(TakeoverKindSchema.parse(kind), kind);
  }
  for (const bad of ['', 'oauth', 'billing', 'LOGIN', null, 42]) {
    assert.equal(TakeoverKindSchema.safeParse(bad).success, false);
  }
});

test('ErrorCode type includes Code Mode error codes alongside runtime error codes', () => {
  const codes: ErrorCode[] = [
    'HUMAN_IN_CONTROL',
    'STALE_EPOCH',
    'STALE_REF',
    'WINDOW_NOT_FOUND',
    'SEMANTIC_UNAVAILABLE',
    'ACTION_BLOCKED',
    'TIMEOUT',
    'RATE_LIMITED',
    'PAYLOAD_TOO_LARGE',
    'EXEC_FAILED',
    'SCRIPT_ERROR',
    'INTERNAL_ERROR',
  ];
  assert.equal(codes.length, 12);
});

test('HubClientCommandSchema validates all 6 discriminated variants and rejects malformed commands', () => {
  const validCommands = [
    { type: 'control.takeover', clientId: 'console-1' },
    { type: 'control.takeover', clientId: 'console-1', locked: true },
    { type: 'control.handback', clientId: 'console-1' },
    { type: 'control.handback', clientId: 'console-1', clearClipboard: true },
    { type: 'control.pause', clientId: 'console-1' },
    { type: 'control.resume', clientId: 'console-1' },
    {
      type: 'window.geometry_update',
      clientId: 'console-1',
      windowId: 'win-1',
      x: 120.5,
      y: -16,
      z: 3,
    },
    { type: 'session.reset', clientId: 'console-1' },
  ] as const;

  const seenTypes = new Set<string>();
  for (const cmd of validCommands) {
    const parsed = HubClientCommandSchema.parse(cmd);
    assert.equal(parsed.type, cmd.type);
    seenTypes.add(parsed.type);
  }
  assert.equal(seenTypes.size, 6, 'All 6 HubClientCommandSchema variants must be covered');

  const invalidCommands: ReadonlyArray<{ label: string; payload: unknown }> = [
    { label: 'unknown command type', payload: { type: 'control.force_unlock', clientId: 'c1' } },
    { label: 'empty clientId on takeover', payload: { type: 'control.takeover', clientId: '' } },
    { label: 'non-boolean locked', payload: { type: 'control.takeover', clientId: 'c1', locked: 'yes' } },
    { label: 'empty clientId on handback', payload: { type: 'control.handback', clientId: '' } },
    { label: 'empty clientId on pause', payload: { type: 'control.pause', clientId: '' } },
    { label: 'empty clientId on resume', payload: { type: 'control.resume', clientId: '' } },
    { label: 'empty clientId on session.reset', payload: { type: 'session.reset', clientId: '' } },
    {
      label: 'empty windowId on window.geometry_update',
      payload: { type: 'window.geometry_update', clientId: 'c1', windowId: '', x: 0, y: 0, z: 1 },
    },
    {
      label: 'non-integer z on window.geometry_update',
      payload: { type: 'window.geometry_update', clientId: 'c1', windowId: 'w1', x: 0, y: 0, z: 2.5 },
    },
  ];

  for (const { label, payload } of invalidCommands) {
    assert.equal(
      HubClientCommandSchema.safeParse(payload).success,
      false,
      `Expected HubClientCommandSchema to reject: ${label}`,
    );
  }
});

test('node ref formatting and parsing handle valid and malformed refs', () => {
  for (const [epoch, snapId, nodeId, expected] of [
    [0, 's0', 'n1', '@e0:s0:n1'],
    [3, 'snap_01', 'e42', '@e3:snap_01:e42'],
    [128, 'cdp-win.7', 'btn-submit_2', '@e128:cdp-win.7:btn-submit_2'],
  ] as const) {
    const formatted = formatNodeRef(epoch, snapId, nodeId);
    assert.equal(formatted, expected);
    assert.deepEqual(parseNodeRef(formatted), { epoch, snapId, nodeId });
  }

  for (const malformed of [
    '@bad',
    '',
    'e3:snap_01:e42',
    '@snapshot:e42',
    '@e-1:snap_01:e42',
    '@eabc:snap_01:e42',
    '@e9999999999999999999999:snap_01:e42',
    '@e3::e42',
    '@e3:snap_01:',
    '@e3:snap_01:e42:extra',
    '@e3:snap 01:e42',
    '@e3:snap_01:e 42',
    ' @e3:snap_01:e42',
  ]) {
    assert.equal(parseNodeRef(malformed), null, `Expected parseNodeRef("${malformed}") to be null`);
  }
});

test('package self-reference resolves live TypeScript source under hi0-source export condition', async () => {
  const pkg = await import('@hi0/protocol');
  assert.equal(pkg.formatNodeRef, formatNodeRef);
  assert.equal(pkg.TakeoverKindSchema, TakeoverKindSchema);
  assert.deepEqual(pkg.CODE_MODE_TOOL_NAMES, CODE_MODE_TOOL_NAMES);
});

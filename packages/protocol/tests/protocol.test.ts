import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_MCP_TOOL_NAMES,
  CODE_MODE_TOOL_NAMES,
  HubClientCommandSchema,
  MCP_TOOL_NAMES,
  SETTINGS_OPEN_TARGETS,
  SETTINGS_ROUTES,
  TakeoverKindSchema,
  isSettingsRouteId,
  MANAGED_PROVIDER_IDS,
  MANAGED_AUTH_KINDS,
  MANAGED_EFFORT_MODES,
  MANAGED_SESSION_STATUSES,
  MANAGED_INPUT_MODES,
  MANAGED_PROVIDER_PRESETS,
  MANAGED_TURN_HEARTBEAT_PHASES,
  ManagedProviderIdSchema,
  ManagedSessionEventSchema,
  enrichModelInfo,
  formatNodeRef,
  inferModelCapabilities,
  isCustomRelayProviderId,
  normalizeRelayProtocol,
  parseNodeRef,
  slugifyRelayProfileId,
  type ActivityEntry,
  type ActivityHighlight,
  type ActivityLiveHierarchy,
  type ErrorCode,
  type ManagedSessionEvent,
  type PendingHostFolderLinkRequest,
  type StudioOutputAppSpec,
  type VisualTracePhase,
  type VisualTracePhaseKind,
  type WorkspaceOutputItem,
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

test('Managed Agent protocol enums and event discriminated union cover all canonical variants', () => {
  assert.deepEqual([...MANAGED_PROVIDER_IDS], [
    'anthropic',
    'openai',
    'gemini',
    'gateway',
    'openrouter',
    'deepseek',
    'zai',
    'moonshot',
    'qwen',
    'custom',
    'ollama',
    'lmstudio',
    'codex',
    'grok',
  ]);
  assert.deepEqual([...MANAGED_AUTH_KINDS], ['api_key', 'oauth', 'optional_key']);
  assert.deepEqual([...MANAGED_EFFORT_MODES], ['auto_fast', 'low', 'medium', 'high']);
  assert.deepEqual([...MANAGED_SESSION_STATUSES], [
    'idle',
    'running',
    'waiting_human',
    'waiting_question',
    'cancelled',
    'error',
  ]);
  assert.deepEqual([...MANAGED_INPUT_MODES], ['auto', 'prompt', 'steer', 'followup', 'ask']);
  assert.deepEqual([...MANAGED_TURN_HEARTBEAT_PHASES], [
    'thinking',
    'generating_tool',
    'executing_tool',
  ]);

  for (const id of MANAGED_PROVIDER_IDS) {
    assert.equal(ManagedProviderIdSchema.parse(id), id);
  }
  assert.equal(ManagedProviderIdSchema.parse('custom:claude-relay'), 'custom:claude-relay');

  const events: ManagedSessionEvent[] = [
    {
      type: 'session.updated',
      seq: 1,
      sessionId: 'sess_1',
      timestamp: 1000,
      session: {
        id: 'sess_1',
        agentId: 'default-operator',
        title: 'Build app',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 900,
        updatedAt: 1000,
      },
    },
    { type: 'turn.started', seq: 2, sessionId: 'sess_1', timestamp: 1001, turnId: 't1', mode: 'prompt' },
    { type: 'text.delta', seq: 3, sessionId: 'sess_1', timestamp: 1002, delta: 'Hello' },
    { type: 'thought.delta', seq: 4, sessionId: 'sess_1', timestamp: 1003, delta: 'Thinking...' },
    {
      type: 'tool.started',
      seq: 5,
      sessionId: 'sess_1',
      timestamp: 1004,
      tool: { callId: 'c1', toolName: 'read_file', status: 'running', startedAt: 1004 },
    },
    {
      type: 'tool.completed',
      seq: 6,
      sessionId: 'sess_1',
      timestamp: 1005,
      tool: { callId: 'c1', toolName: 'read_file', status: 'completed', startedAt: 1004, endedAt: 1005 },
    },
    {
      type: 'question.asked',
      seq: 7,
      sessionId: 'sess_1',
      timestamp: 1006,
      question: {
        requestId: 'req_1',
        sessionId: 'sess_1',
        questions: [{ id: 'q1', question: 'Which port?', options: [{ id: 'o1', label: '3000' }] }],
        createdAt: 1006,
      },
    },
    {
      type: 'question.answered',
      seq: 8,
      sessionId: 'sess_1',
      timestamp: 1007,
      requestId: 'req_1',
      action: 'answered',
      answers: { q1: '3000' },
    },
    { type: 'steer.accepted', seq: 9, sessionId: 'sess_1', timestamp: 1008, text: 'Use TypeScript' },
    { type: 'turn.completed', seq: 10, sessionId: 'sess_1', timestamp: 1009, stopReason: 'end_turn' },
    { type: 'turn.failed', seq: 11, sessionId: 'sess_1', timestamp: 1010, error: 'Cancelled', cancelled: true },
    {
      type: 'turn.heartbeat',
      seq: 12,
      sessionId: 'sess_1',
      timestamp: 1011,
      turnId: 't1',
      phase: 'executing_tool',
      elapsedMs: 2500,
      activeToolName: 'hi0_execute',
      detail: '128 B stdout · PHASE_ALPHA',
    },
    {
      type: 'sidecar.started',
      seq: 13,
      sessionId: 'sess_1',
      timestamp: 1012,
      queryId: 'ask_1',
      question: 'What step is running?',
      activeTurnId: 't1',
    },
    {
      type: 'sidecar.delta',
      seq: 14,
      sessionId: 'sess_1',
      timestamp: 1013,
      queryId: 'ask_1',
      delta: 'Currently executing PHASE_ALPHA.',
    },
    {
      type: 'sidecar.completed',
      seq: 15,
      sessionId: 'sess_1',
      timestamp: 1014,
      queryId: 'ask_1',
      question: 'What step is running?',
      answer: 'Currently executing PHASE_ALPHA.',
      durationMs: 95,
    },
    {
      type: 'sidecar.failed',
      seq: 16,
      sessionId: 'sess_1',
      timestamp: 1015,
      queryId: 'ask_2',
      error: 'Upstream timeout',
    },
  ];

  assert.equal(events.length, 16);
  for (const ev of events) {
    const parsed = ManagedSessionEventSchema.parse(ev);
    assert.equal(parsed.type, ev.type);
    assert.equal(parsed.seq, ev.seq);
  }
});

test('consolidated activity wire types include windowKey and Studio output metadata', () => {
  const highlight: ActivityHighlight = {
    x: 10,
    y: 20,
    width: 100,
    height: 40,
    space: 'viewport_logical',
    windowKey: 'win:1',
    kind: 'click',
  };
  const phaseKind: VisualTracePhaseKind = 'inspect';
  const phase: VisualTracePhase = {
    id: 'ph_1',
    index: 0,
    kind: phaseKind,
    title: 'Inspect workspace',
    groupKey: 'inspect',
    source: 'coalesced',
    status: 'ok',
    startedAt: 1000,
    finishedAt: 1050,
    elapsedMs: 50,
    stepCount: 1,
    stepSeqs: [1],
    targets: [],
    outputs: [],
  };
  const hierarchy: ActivityLiveHierarchy = {
    client: 'test-client',
    traceId: 'tr_1',
    traceTitle: 'Trace',
    traceSource: 'explicit',
    turnId: 'turn_1',
    turnIndex: 0,
    turnTitle: 'Turn',
    turnStartedAt: 1000,
    turnElapsedMs: 50,
    turnStatus: 'ok',
    phases: [phase],
    stepCount: 1,
  };
  const entry: ActivityEntry = {
    actionId: 'act_1',
    client: 'test-client',
    tier: 'T0',
    tool: 'hi0_search',
    summary: 'Search',
    status: 'ok',
    startedAt: 1000,
    outputTail: '',
    highlight,
  };
  const studio: StudioOutputAppSpec = {
    studioId: 'studio_1',
    port: 4173,
    entryPath: 'out/app/index.html',
    healthPath: '/health',
  };
  const output: WorkspaceOutputItem = {
    path: 'out/app',
    name: 'app',
    kind: 'studio',
    studio,
    area: 'out',
    size: 0,
    mtimeMs: 1000,
    isDirectory: true,
  };
  const folderReq: PendingHostFolderLinkRequest = {
    id: 'req_1',
    hostPath: '/tmp/project',
    name: 'project',
    client: 'test-client',
    requestedAt: 1000,
  };

  assert.equal(highlight.windowKey, 'win:1');
  assert.equal(hierarchy.phases[0]?.kind, 'inspect');
  assert.equal(entry.tool, 'hi0_search');
  assert.equal(output.kind, 'studio');
  assert.equal(output.studio?.port, 4173);
  assert.equal(folderReq.id, 'req_1');
});

test('canonical provider presets, inferModelCapabilities, and relay helpers are browser-safe and consistent', () => {
  assert.equal(MANAGED_PROVIDER_PRESETS.length, 14);
  assert.deepEqual(
    MANAGED_PROVIDER_PRESETS.map((p) => p.id).sort(),
    [...MANAGED_PROVIDER_IDS].sort(),
  );

  const claude55 = inferModelCapabilities('claude-sonnet-5-5', 'anthropic');
  assert.equal(claude55.contextWindow, 1_000_000);
  assert.equal(claude55.reasoning, true);
  assert.equal(claude55.vision, true);

  const glm54 = inferModelCapabilities('glm-5.4');
  assert.equal(glm54.contextWindow, 1_048_576);
  assert.equal(glm54.reasoning, true);
  assert.equal(glm54.vision, true);

  const enriched = enrichModelInfo({ id: 'gpt-6.3-astra', source: 'live' }, 'openai');
  assert.equal(enriched.contextWindow, 1_050_000);
  assert.equal(enriched.source, 'live');

  assert.equal(normalizeRelayProtocol('anthropic'), 'anthropic-messages');
  assert.equal(normalizeRelayProtocol('messages'), 'anthropic-messages');
  assert.equal(normalizeRelayProtocol('openai'), 'openai-chat-completions');
  assert.equal(normalizeRelayProtocol(undefined, 'anthropic'), 'anthropic-messages');
  assert.equal(normalizeRelayProtocol(undefined), 'openai-chat-completions');

  assert.equal(isCustomRelayProviderId('custom'), true);
  assert.equal(isCustomRelayProviderId('custom:my-relay'), true);
  assert.equal(isCustomRelayProviderId('anthropic'), false);

  assert.equal(slugifyRelayProfileId('OneAPI Claude'), 'custom:oneapi-claude');
  assert.equal(
    slugifyRelayProfileId('OneAPI Claude', ['custom:oneapi-claude']),
    'custom:oneapi-claude-2',
  );
});

test('SETTINGS_ROUTES and SETTINGS_OPEN_TARGETS define the shared active Settings route manifest', () => {
  assert.deepEqual([...SETTINGS_ROUTES], [
    'general',
    'general/about',
    'general/diagnostics',
    'general/licenses',
    'general/maintenance',
    'appearance',
    'voice',
    'connectors',
    'agent',
    'mcp',
    'network',
  ]);
  assert.deepEqual([...SETTINGS_OPEN_TARGETS], [...SETTINGS_ROUTES, 'close']);
  for (const route of SETTINGS_ROUTES) {
    assert.equal(isSettingsRouteId(route), true, `expected ${route} to be a valid SettingsRouteId`);
  }
  for (const retired of ['resources', 'general/language', 'close', '', null, undefined, 123]) {
    assert.equal(isSettingsRouteId(retired), false, `expected ${String(retired)} to be rejected`);
  }
});

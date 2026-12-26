import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBulkSessionExportJson,
  buildSessionExportFilename,
  buildSessionExportJson,
  buildSessionExportMarkdown,
  buildStepScreenshotUrl,
  collectSessionReplayFrames,
  type SessionExportJson,
} from '../src/managed-agent/session-export';
import { buildPromptPayloadWithAttachments } from '../src/managed-agent/workspace-attachments';
import type { ManagedSessionDetail } from '../src/managed-agent/types';
import type { LiveWorkspaceOutput } from '../src/types/activity';

const SAMPLE_OUTPUTS: LiveWorkspaceOutput[] = [
  {
    name: '2026-12-24-report.md',
    title: 'Quarterly Summary',
    path: '/workspace/outputs/2026-12-24-report.md',
    size: 2048,
    mtimeMs: 1_700_000_005_000,
    isDirectory: false,
    area: 'out',
  },
];

const SAMPLE_SESSION: ManagedSessionDetail = {
  id: 'wrun_abc123456789',
  agentId: 'default-operator',
  title: 'Audit Dashboard Pricing',
  status: 'idle',
  provider: 'gemini',
  model: 'gemini-3-pro',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_010_000,
  messages: [
    {
      id: 'msg_1',
      sessionId: 'wrun_abc123456789',
      role: 'user',
      text: 'Open the dashboard and capture the pricing table.',
      createdAt: 1_700_000_001_000,
    },
    {
      id: 'msg_2',
      sessionId: 'wrun_abc123456789',
      role: 'assistant',
      text: 'Captured the pricing table and saved a summary report.',
      thought: 'Need to take a screenshot first.',
      createdAt: 1_700_000_008_000,
      toolTraces: [
        {
          callId: 'call_1',
          toolName: 'hi0_screenshot',
          status: 'completed',
          startedAt: 1_700_000_002_000,
          endedAt: 1_700_000_002_350,
          inputPreview: '{"scope":"desktop"}',
          outputPreview: '{"ok":true}',
          screenshots: [
            {
              id: 'shot_1',
              filename: 'step_1.png',
              mimeType: 'image/png',
              bytes: 12345,
              capturedAt: 1_700_000_002_350,
            },
          ],
        },
        {
          callId: 'call_2',
          toolName: 'hi0_execute',
          status: 'completed',
          startedAt: 1_700_000_003_000,
          endedAt: 1_700_000_004_100,
          inputPreview: '{"code":"hi0.deliver(...)"}',
          outputPreview: '{"ok":true}',
          screenshots: [
            {
              id: 'shot_2',
              filename: 'step_2.jpg',
              mimeType: 'image/jpeg',
              bytes: 9876,
              capturedAt: 1_700_000_004_100,
            },
          ],
        },
      ],
    },
  ],
};

test('session-export builds valid JSON and Markdown with deliverables and screenshot refs', () => {
  const json: SessionExportJson = buildSessionExportJson(
    SAMPLE_SESSION,
    SAMPLE_OUTPUTS,
    '2026-12-24T12:00:00.000Z',
  );
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.session.id, SAMPLE_SESSION.id);
  assert.equal(json.session.model, 'gemini-3-pro');
  assert.equal(json.deliverables.length, 1);
  assert.equal(json.messages.length, 2);
  assert.equal(json.messages[1]!.toolTraces.length, 2);
  assert.equal(
    json.messages[1]!.toolTraces[0]!.screenshots[0]!.apiPath,
    '/api/managed/sessions/wrun_abc123456789/screenshots/step_1.png',
  );

  const md = buildSessionExportMarkdown(
    SAMPLE_SESSION,
    SAMPLE_OUTPUTS,
    '2026-12-24T12:00:00.000Z',
  );
  assert.ok(md.includes('# Audit Dashboard Pricing'));
  assert.ok(md.includes('## Deliverables'));
  assert.ok(md.includes('/workspace/outputs/2026-12-24-report.md'));
  assert.ok(md.includes('step_1.png'));
  assert.ok(md.includes('step_2.jpg'));
  assert.ok(md.includes('Open the dashboard and capture the pricing table.'));

  const mdFilename = buildSessionExportFilename(SAMPLE_SESSION, 'md');
  assert.match(mdFilename, /^hi0-session-audit-dashboard-pricing-\d{4}-\d{2}-\d{2}\.md$/);
});

test('session-export preserves backward compatibility for legacy sessions without screenshots', () => {
  const legacySession: ManagedSessionDetail = {
    ...SAMPLE_SESSION,
    messages: [
      {
        id: 'legacy_1',
        sessionId: SAMPLE_SESSION.id,
        role: 'assistant',
        text: 'Legacy reply',
        createdAt: 1_700_000_001_000,
        toolTraces: [
          {
            callId: 'legacy_call',
            toolName: 'hi0_search',
            status: 'completed',
            startedAt: 1_700_000_001_000,
            endedAt: 1_700_000_001_200,
          },
        ],
      },
    ],
  };

  const json = buildSessionExportJson(legacySession, []);
  assert.deepEqual(json.messages[0]!.toolTraces[0]!.screenshots, []);
  const md = buildSessionExportMarkdown(legacySession, []);
  assert.ok(md.includes('Legacy reply'));
  assert.ok(md.includes('hi0_search'));
});

test('collectSessionReplayFrames orders captured step screenshots chronologically', () => {
  const frames = collectSessionReplayFrames(SAMPLE_SESSION, null, new Map(), 'en');
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.frameIndex, 0);
  assert.equal(frames[0]!.screenshot.filename, 'step_1.png');
  assert.equal(frames[1]!.frameIndex, 1);
  assert.equal(frames[1]!.screenshot.filename, 'step_2.jpg');
  assert.ok(buildStepScreenshotUrl('wrun_abc', 'step_1.png').includes('/api/managed/sessions/wrun_abc/screenshots/step_1.png'));
});

test('buildPromptPayloadWithAttachments formats workspace input paths and image payloads', () => {
  const payload = buildPromptPayloadWithAttachments({
    text: 'Check this chart',
    images: [
      {
        mimeType: 'image/png',
        data: 'AAAA',
        previewUrl: 'data:image/png;base64,AAAA',
        name: 'chart.png',
        workspacePath: '/workspace/input/chart.png',
      },
    ],
    files: [
      {
        id: 'f1',
        name: 'data.csv',
        path: '/workspace/input/data.csv',
        uploading: false,
      },
    ],
    imageFallbackText: 'Image fallback',
    fileFallbackText: 'File fallback',
  });

  assert.ok(payload);
  assert.ok(payload.text.includes('Check this chart'));
  assert.ok(payload.text.includes('[Workspace input files: /workspace/input/data.csv, /workspace/input/chart.png]'));
  assert.deepEqual(payload.images, [{ mimeType: 'image/png', data: 'AAAA' }]);
});

test('buildBulkSessionExportJson bundles multiple sessions with per-session deliverables', () => {
  const outputsBySession = new Map<string, LiveWorkspaceOutput[]>([
    [SAMPLE_SESSION.id, SAMPLE_OUTPUTS],
  ]);
  const secondSession = {
    ...SAMPLE_SESSION,
    id: 'wrun_second987654',
    title: 'Second Task',
    status: 'error' as const,
    messages: [],
  };
  const bundle = buildBulkSessionExportJson(
    [SAMPLE_SESSION, secondSession],
    outputsBySession,
    '2026-12-26T10:00:00.000Z',
  );
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.exportedAt, '2026-12-26T10:00:00.000Z');
  assert.equal(bundle.count, 2);
  assert.equal(bundle.sessions.length, 2);
  assert.equal(bundle.sessions[0]!.session.id, SAMPLE_SESSION.id);
  assert.equal(bundle.sessions[0]!.deliverables.length, 1);
  assert.equal(bundle.sessions[1]!.session.id, 'wrun_second987654');
  assert.equal(bundle.sessions[1]!.deliverables.length, 0);
});

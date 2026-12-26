import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_LOCALE, getLocale, loadI18nNamespace, setLocale } from '../src/i18n';
import {
  formatRuntimeEnvironmentSummary,
  presentDoctorCheck,
} from '../src/lib/diagnostics-copy';
import {
  buildApprovalTechnicalDetails,
  formatApprovalPreview,
  formatApprovalPreviewLines,
  formatConnectorActionTitle,
  formatConnectorName,
  formatTraceToolLabel,
  humanizeIdentifier,
  type ApprovalPresentationInput,
} from '../src/lib/human-copy';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`)}`,
);

test('humanizeIdentifier converts snake_case, kebab-case, and camelCase to sentence case while preserving acronyms', () => {
  assert.equal(humanizeIdentifier('github_create_comment'), 'GitHub create comment');
  assert.equal(humanizeIdentifier('custom_future_tool_v2'), 'Custom future tool v2');
  assert.equal(humanizeIdentifier('apple-container'), 'Apple container');
  assert.equal(humanizeIdentifier('fetchPrUrl'), 'Fetch PR URL');
  assert.equal(humanizeIdentifier(''), '');
});

test('connector approval formatting produces plain titles, readable key-value previews, and structured technical details', () => {
  const item: ApprovalPresentationInput = {
    connector: 'github',
    toolName: 'github_comment_issue',
    args: {
      repo: 'Rowtion/hi0-computer',
      number: 42,
      body: 'Ready for review after lint pass.',
    },
    argHash: 'a1b2c3d4e5f678901234567890abcdef',
  };

  assert.equal(formatConnectorName(item.connector, 'en'), 'GitHub');
  assert.equal(formatConnectorName('slack', 'en'), 'Slack');
  assert.equal(formatConnectorName('telegram', 'en'), 'Telegram');
  assert.equal(formatConnectorName('linear_sync', 'en'), 'Linear sync');

  assert.equal(formatConnectorActionTitle(item, 'en'), 'Post a comment on #42');
  assert.equal(formatConnectorActionTitle(item, 'zh-Hans'), '在 #42 上发表评论');
  assert.equal(
    formatConnectorActionTitle({ toolName: 'future_custom_action' }, 'en'),
    'Future custom action',
  );

  // When summary/description/argsPreview are empty, formats args as readable key-value lines (never raw JSON)
  const preview = formatApprovalPreview(item, 'en');
  assert.match(preview, /Repository: Rowtion\/hi0-computer/);
  assert.match(preview, /Comment: Ready for review after lint pass\./);
  assert.doesNotMatch(preview, /"repo"/);
  assert.doesNotMatch(preview, /^\{/);

  // Raw signature summary from connector-broker fallback is bypassed in favor of readable args
  const sigLines = formatApprovalPreviewLines(
    {
      ...item,
      summary: 'github:github_comment_issue(repo, number, body)',
    },
    'en',
  );
  assert.ok(sigLines.some((line) => line.includes('Repository: Rowtion/hi0-computer')));
  assert.ok(!sigLines.some((line) => line.includes('github:github_comment_issue')));

  // Plain-language summary is preserved when provided
  assert.equal(
    formatApprovalPreview({ ...item, summary: 'Comment on PR #42 in Rowtion/hi0-computer' }, 'en'),
    'Comment on PR #42 in Rowtion/hi0-computer',
  );

  const tech = buildApprovalTechnicalDetails(item, 'en');
  assert.ok(tech.some((entry) => entry.value === 'github_comment_issue'));
  assert.ok(tech.some((entry) => entry.value.includes('#a1b2c3d4')));
  assert.ok(tech.some((entry) => entry.value.includes('"repo": "Rowtion/hi0-computer"')));
});

test('NeedsYouTray renders plain-language approval cards by default and hides raw tool IDs, hashes, and JSON behind TechnicalDetailsDisclosure', async () => {
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray.js');
  const prevLocale = getLocale();
  try {
    await setLocale('en', { persist: false });
    const html = renderToStaticMarkup(
      React.createElement(NeedsYouTray, {
        pendingApprovals: [
          {
            id: 'apr_42',
            connector: 'github',
            toolName: 'github_comment_issue',
            args: {
              repo: 'Rowtion/hi0-computer',
              number: 42,
              body: 'Ready for review after lint pass.',
            },
            argHash: '9f8e7d6c5b4a3210fedcba9876543210',
          },
        ],
      }),
    );

    assert.ok(html.includes('GitHub'));
    assert.ok(html.includes('Post a comment on #42'));
    assert.ok(html.includes('Repository: Rowtion/hi0-computer'));
    assert.ok(html.includes('Comment: Ready for review after lint pass.'));
    assert.ok(html.includes('Technical details'));
    assert.ok(html.includes('aria-expanded="false"'));

    // Zero raw tool IDs, SHA-256 hashes, or JSON strings in collapsed default render
    assert.ok(!html.includes('github_comment_issue'));
    assert.ok(!html.includes('#9f8e7d6c'));
    assert.ok(!html.includes('&quot;repo&quot;'));
  } finally {
    await setLocale(prevLocale || DEFAULT_LOCALE, { persist: false });
  }
});

test('formatTraceToolLabel maps known Spirit Orb tools to localized phrases and falls back to sentence case for unknown tools', () => {
  assert.equal(formatTraceToolLabel('shell', 'en'), 'Running command');
  assert.equal(formatTraceToolLabel('shell_exec', 'en'), 'Running command');
  assert.equal(formatTraceToolLabel('github_create_comment', 'en'), 'Checking GitHub');
  assert.equal(formatTraceToolLabel('slack_post_message', 'en'), 'Checking Slack');
  assert.equal(formatTraceToolLabel('telegram_send_message', 'en'), 'Checking Telegram');
  assert.equal(formatTraceToolLabel('quick_web_search', 'en'), 'Searching the web');
  assert.equal(formatTraceToolLabel('synthesize_intelligent_ui', 'en'), 'Crafting visual card');
  assert.equal(formatTraceToolLabel('hi0_screenshot', 'en'), 'Taking screenshot');

  assert.equal(formatTraceToolLabel('shell', 'zh-Hans'), '正在执行命令');
  assert.equal(formatTraceToolLabel('github_create_comment', 'zh-Hans'), '正在访问 GitHub');

  // Safe sentence-case fallback for unknown future tools
  assert.equal(formatTraceToolLabel('sync_calendar_events', 'en'), 'Sync calendar events');
  assert.equal(formatTraceToolLabel('custom_ml_pipeline', 'zh-Hans'), 'Custom ml pipeline');
});

test('formatRuntimeEnvironmentSummary formats OS, architecture, and runtime cleanly in EN and ZH', async () => {
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  assert.equal(
    formatRuntimeEnvironmentSummary(
      { version: '0.4.0', platform: 'darwin', arch: 'arm64', runtimeKind: 'apple-container' },
      'en',
    ),
    'Hi0 Computer 0.4.0 · macOS (Apple Silicon) · Native container',
  );
  assert.equal(
    formatRuntimeEnvironmentSummary(
      { version: '0.4.0', platform: 'win32', arch: 'x64', runtimeKind: 'wsl2' },
      'en',
    ),
    'Hi0 Computer 0.4.0 · Windows (64-bit) · WSL 2',
  );
  assert.equal(
    formatRuntimeEnvironmentSummary(
      { version: '0.4.0', platform: 'linux', arch: 'x64', runtimeKind: 'docker' },
      'en',
    ),
    'Hi0 Computer 0.4.0 · Linux (64-bit) · Docker',
  );
  assert.equal(
    formatRuntimeEnvironmentSummary(
      { version: '0.4.0', platform: 'darwin', arch: 'arm64', runtimeKind: 'apple-container' },
      'zh-Hans',
    ),
    'Hi0 Computer 0.4.0 · macOS (Apple 芯片) · 原生容器',
  );
});

test('presentDoctorCheck maps known and unknown checks to plain copy, exposes direct settings navigation, and moves CLI/URLs to technicalDetails', async () => {
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const nodePass = presentDoctorCheck(
    {
      id: 'node-version',
      label: 'Node.js',
      status: 'pass',
      detail: 'v22.14.0 (>= 22 required)',
    },
    'en',
  );
  assert.equal(nodePass.title, 'Node.js');
  assert.equal(nodePass.summary, 'Version 22 ready');
  assert.deepEqual(nodePass.technicalDetails, []);

  const mcpWarn = presentDoctorCheck(
    {
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'warn',
      detail: '2 detected (Claude Code, Cursor), 0 connected',
      advice:
        'Run `pnpm hi0 init` (or open Settings -> AI Users & Connections in Hi0 Computer) to connect them.',
    },
    'en',
  );
  assert.equal(mcpWarn.title, 'AI App Connections');
  assert.equal(
    mcpWarn.summary,
    '2 AI apps found on this computer (Claude Code, Cursor), none connected yet',
  );
  assert.equal(mcpWarn.action, 'openMcpSettings');
  assert.ok(!mcpWarn.summary.includes('pnpm hi0 init'));
  assert.ok(!(mcpWarn.guidance ?? '').includes('AI Users & Connections'));
  assert.ok(mcpWarn.technicalDetails.some((d) => d.value === 'pnpm hi0 init'));
  assert.ok(
    mcpWarn.technicalDetails.every((d) => !d.value.includes('AI Users & Connections')),
    'Stale AI Users & Connections text must never leak even into technical details',
  );

  const mcpNone = presentDoctorCheck(
    {
      id: 'mcp-clients',
      label: 'MCP Clients',
      status: 'warn',
      detail: 'No supported AI MCP clients detected on this machine',
      advice: 'Configure any Streamable HTTP MCP client manually with URL http://127.0.0.1:1108/mcp.',
    },
    'en',
  );
  assert.equal(mcpNone.action, 'openMcpSettings');
  assert.ok(!mcpNone.summary.includes('http://127.0.0.1:1108/mcp'));
  assert.ok(!(mcpNone.guidance ?? '').includes('http://127.0.0.1:1108/mcp'));
  assert.ok(mcpNone.technicalDetails.some((d) => d.value === 'http://127.0.0.1:1108/mcp'));

  const skillPass = presentDoctorCheck(
    {
      id: 'agent-skill',
      label: 'Hi0 Computer Skill',
      status: 'pass',
      detail: 'Installed at /Users/demo/.agents/skills/hi0-computer',
    },
    'en',
  );
  assert.equal(skillPass.title, 'Hi0 Computer Skill');
  assert.equal(skillPass.summary, 'Installed and ready');
  assert.deepEqual(skillPass.technicalDetails, []);

  const unknownCheck = presentDoctorCheck(
    {
      id: 'custom_check',
      label: '',
      status: 'warn',
      detail: 'Custom issue at http://127.0.0.1:9999/health',
      advice: 'Run `docker ps` to inspect.',
    },
    'en',
  );
  assert.equal(unknownCheck.title, 'Custom check');
  assert.ok(!unknownCheck.summary.includes('http://127.0.0.1:9999/health'));
  assert.ok(unknownCheck.technicalDetails.some((d) => d.value === 'docker ps'));
  assert.ok(unknownCheck.technicalDetails.some((d) => d.value === 'http://127.0.0.1:9999/health'));
});

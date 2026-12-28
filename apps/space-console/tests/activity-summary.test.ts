import assert from 'node:assert/strict';
import test from 'node:test';
import { setLocale } from '../src/i18n';
import {
  formatActivitySummary,
  formatMcpToolName,
  type LocalizableActivitySummary,
} from '../src/lib/activity-summary';

test('formatActivitySummary localizes structured MCP tool summaries across EN and zh-Hans', async () => {
  const entries: Array<LocalizableActivitySummary & { en: string; zh: string }> = [
    {
      summary: 'Check status & windows',
      summaryI18n: { key: 'activity.tool.appList' },
      en: 'Check status & windows',
      zh: '查看运行状态与窗口',
    },
    {
      summary: 'Open chromium',
      summaryI18n: { key: 'activity.tool.appLaunch', params: { app: 'chromium' } },
      en: 'Open chromium',
      zh: '打开 chromium',
    },
    {
      summary: 'Inspect UI tree · page',
      summaryI18n: { key: 'activity.tool.observePage' },
      en: 'Read screen elements · page',
      zh: '读取界面元素 · 页面',
    },
    {
      summary: 'Canvas draw · 5 strokes',
      summaryI18n: { key: 'activity.tool.pointerStrokeCount', params: { count: 5 } },
      en: 'Canvas draw · 5 strokes',
      zh: '画布绘制 · 5 笔',
    },
    {
      summary: 'Screenshot (desktop) → /workspace/out/shot.png',
      summaryI18n: {
        key: 'activity.tool.screenshotSave',
        params: { scope: 'desktop', path: '/workspace/out/shot.png' },
      },
      en: 'Screenshot (desktop) → /workspace/out/shot.png',
      zh: '截屏 (desktop) → /workspace/out/shot.png',
    },
    {
      summary: 'Wait for UI to settle',
      summaryI18n: { key: 'activity.tool.waitSettled' },
      en: 'Wait for UI to settle',
      zh: '等待界面稳定',
    },
    {
      summary: 'File write · /workspace/out/report.md',
      summaryI18n: {
        key: 'activity.tool.workspaceFiles',
        params: { action: 'write', path: '/workspace/out/report.md' },
      },
      en: 'File write · /workspace/out/report.md',
      zh: '文件 write · /workspace/out/report.md',
    },
    {
      summary: 'Pointer drag (910, 138)',
      summaryI18n: {
        key: 'activity.tool.pointerCoords',
        params: { action: 'drag', x: 910, y: 138 },
      },
      en: 'Drag (910, 138)',
      zh: '拖拽 (910, 138)',
    },
    {
      summary: 'Pointer click',
      summaryI18n: {
        key: 'activity.tool.pointerAction',
        params: { action: 'click' },
      },
      en: 'Click',
      zh: '点击',
    },
    {
      summary: 'mousePressed',
      summaryI18n: {
        key: 'activity.tool.pointerAction',
        params: { action: 'mousePressed' },
      },
      en: 'Click',
      zh: '点击',
    },
  ];

  await setLocale('en', { persist: false });
  for (const e of entries) {
    assert.equal(formatActivitySummary(e, 'en'), e.en);
  }

  await setLocale('zh-Hans', { persist: false });
  for (const e of entries) {
    assert.equal(formatActivitySummary(e, 'zh-Hans'), e.zh);
  }

  // Raw command summaries without summaryI18n pass through untouched
  assert.equal(formatActivitySummary({ summary: 'ls -la /workspace' }, 'en'), 'ls -la /workspace');

  // Managed-agent tool aliases (write_file, read_file, shell, execute_code) localize cleanly in L4 pills
  assert.equal(formatMcpToolName('write_file', 'zh-Hans'), '读写文件');
  assert.equal(formatMcpToolName('read_file', 'zh-Hans'), '读写文件');
  assert.equal(formatMcpToolName('execute_code', 'zh-Hans'), '代码执行');
});

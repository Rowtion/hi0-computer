import { basename } from 'node:path';
import type {
  ActivityEntry,
  McpToolName,
  VisualTracePhase,
  VisualTracePhaseKind,
} from '@hi0/protocol';

export type { VisualTracePhase, VisualTracePhaseKind };

export interface StepPhaseClassification {
  kind: VisualTracePhaseKind;
  groupKey: string;
  singleTitle: string;
  target?: string;
  /** True for low-level probe/wait steps that should fold silently into an active GUI/browse phase. */
  absorbIntoGui?: boolean;
  /** Optional parsed outcome count (e.g. search matches or test passes). */
  matchCount?: number;
  testPassed?: number;
  testFailed?: number;
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[a-z0-9]+$/i;
const SHELL_SEARCH_RE = /^\s*(?:rg|ripgrep|grep|egrep|fgrep|git\s+grep|find|fd|ag|ack)\b/i;
const SHELL_READ_RE =
  /^\s*(?:cat|head|tail|sed\s+-n|ls|tree|stat|wc|file|pwd|git\s+(?:status|log|diff|show|branch))\b/i;
const SHELL_TEST_RE =
  /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:--filter\s+\S+\s+)?(?:test|typecheck|lint|build|check)\b|\b(?:vitest|jest|pytest|unittest|cargo\s+(?:test|check|build)|go\s+(?:test|build)|node\s+(?:--import\s+\S+\s+)?--test|tsc\b|eslint\b|ruff\b|mypy\b)/i;
const SHELL_INSTALL_RE = /^\s*(?:hi0-app\s+install|apt(?:-get)?\s+install|pip3?\s+install|npm\s+install|pnpm\s+add)\s+([^\n;&|]+)/i;
const SHELL_GIT_WRITE_RE = /^\s*git\s+(?:add|commit|push|checkout|switch|merge|rebase)\b/i;
const URL_RE = /^https?:\/\//i;
const TEMP_ARTIFACT_RE = /(?:^|\/)(?:\.~lock\.[^/]+#|\.DS_Store|thumbs\.db|[^/]+\.(?:tmp|swp|part))$/i;

export function isNoisePhaseArtifact(filePath: string): boolean {
  const clean = filePath.trim();
  if (!clean) return true;
  return TEMP_ARTIFACT_RE.test(clean);
}

function compactPath(raw: string): string {
  const clean = raw.replace(/^\/(?:workspace|host|projects)\//, '').replace(/^\/+/, '').trim();
  if (!clean) return raw.trim();
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 3) return parts.join('/');
  return `${parts[parts.length - 3]}/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function extractUrlHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url.slice(0, 40);
  } catch {
    return url.replace(/^https?:\/\//i, '').split('/')[0] || url.slice(0, 40);
  }
}

function parseShellTestOutcome(outputTail?: string): { passed?: number; failed?: number } {
  if (!outputTail) return {};
  // Node test runner: "ℹ pass 144" / "ℹ fail 0"
  const nodePass = /ℹ\s*pass\s+(\d+)/i.exec(outputTail);
  const nodeFail = /ℹ\s*fail\s+(\d+)/i.exec(outputTail);
  if (nodePass) {
    return {
      passed: Number(nodePass[1]),
      failed: nodeFail ? Number(nodeFail[1]) : 0,
    };
  }
  // Pytest / Vitest / Jest: "12 passed", "2 failed"
  const genPass = /\b(\d+)\s+passed\b/i.exec(outputTail);
  const genFail = /\b(\d+)\s+failed\b/i.exec(outputTail);
  if (genPass || genFail) {
    return {
      ...(genPass ? { passed: Number(genPass[1]) } : {}),
      ...(genFail ? { failed: Number(genFail[1]) } : {}),
    };
  }
  return {};
}

function countSearchMatches(outputTail?: string, exitCode?: number): number | undefined {
  if (exitCode === 1 && (!outputTail || !outputTail.trim())) return 0;
  if (!outputTail || !outputTail.trim()) return undefined;
  const lines = outputTail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines.length : undefined;
}

function normalizeAppLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean) return 'Desktop';
  const lower = clean.toLowerCase();
  if (lower.includes('chrom')) return 'Chromium';
  if (
    lower.includes('libreoffice') ||
    lower === 'soffice' ||
    lower.startsWith('soffice.') ||
    lower === 'scalc' ||
    lower === 'swriter' ||
    lower === 'simpress'
  ) {
    return 'LibreOffice';
  }
  if (lower.includes('code') || lower.includes('vscode')) return 'VS Code';
  if (lower.includes('gimp')) return 'GIMP';
  if (lower.includes('inkscape')) return 'Inkscape';
  return clean.slice(0, 28);
}

/**
 * Classify a single L4 tool step (using input + post-execution outcome) into an L3
 * semantic phase bucket and outcome-aware human-readable title.
 */
export function classifyStepForPhase(
  entry: Pick<
    ActivityEntry,
    'tool' | 'summary' | 'command' | 'status' | 'exitCode' | 'outputTail' | 'savedPath' | 'workspaceDiff' | 'strokeCount'
  >,
  input?: Record<string, unknown>,
  extra?: { activeApp?: string; resultTitle?: string; resultUrl?: string },
): StepPhaseClassification {
  const tool: McpToolName = entry.tool;
  const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
  const pathArg = typeof input?.path === 'string' ? input.path.trim() : '';
  const appArg = typeof input?.app === 'string' ? input.app.trim() : '';
  const urlArg = typeof input?.url === 'string' ? input.url.trim() : '';
  const queryArg = typeof input?.query === 'string' ? input.query.trim() : '';
  const isScreenshotTool = tool === 'ui_screenshot' || (tool as string) === 'hi0_screenshot';
  const rawCandidate = isScreenshotTool
    ? undefined
    : entry.savedPath || entry.workspaceDiff?.find((p) => !isNoisePhaseArtifact(p));
  const producedArtifact = rawCandidate && !isNoisePhaseArtifact(rawCandidate) ? rawCandidate : undefined;

  if ((tool as string) === 'hi0_execute') {
    const lang = typeof input?.language === 'string' ? input.language.trim().toLowerCase() : 'code';
    const customTitle = typeof input?.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 64) : '';
    const label = lang === 'python' ? 'Python' : lang === 'javascript' || lang === 'js' ? 'JavaScript' : 'Code';
    return {
      kind: 'run',
      groupKey: `code-mode:${Date.now()}`,
      singleTitle:
        customTitle ||
        (producedArtifact
          ? `Ran ${label} → ${basename(producedArtifact)}`
          : entry.status === 'running'
            ? `Running ${label} script`
            : `Ran ${label} script`),
      ...(producedArtifact ? { target: compactPath(producedArtifact) } : {}),
    };
  }

  if ((tool as string) === 'hi0_search') {
    return {
      kind: 'inspect',
      groupKey: 'inspect',
      singleTitle: queryArg ? `Searched capabilities (${queryArg.slice(0, 24)})` : 'Checked space status',
      absorbIntoGui: true,
    };
  }

  if (tool === 'human_takeover') {
    const kind = typeof input?.kind === 'string' && input.kind.trim() ? input.kind.trim() : 'review';
    return {
      kind: 'takeover',
      groupKey: `takeover:${kind}`,
      singleTitle: `Waiting for human (${kind})`,
    };
  }

  if (tool === 'workspace_files') {
    const summaryText = (entry.summary ?? '').trim();
    const inferredAction =
      action ||
      (/^(?:write_file|wrote)\b/i.test(summaryText)
        ? 'write'
        : /^(?:edit_file|patch_file|edited)\b/i.test(summaryText)
          ? 'edit'
          : /^mkdir\b/i.test(summaryText)
            ? 'mkdir'
            : /^(?:copy_file|copied)\b/i.test(summaryText)
              ? 'copy'
              : /^(?:list_files?|listed)\b/i.test(summaryText)
                ? 'list'
                : '');
    const summaryTargetMatch = summaryText.match(
      /^(?:write_file|edit_file|patch_file|read_file|list_files?|mkdir|copy_file)\s+(.+)$/i,
    );
    const inferredTarget = pathArg || summaryTargetMatch?.[1]?.trim() || '';
    if (
      inferredAction === 'edit' ||
      inferredAction === 'write' ||
      inferredAction === 'mkdir' ||
      inferredAction === 'copy'
    ) {
      const target = inferredTarget
        ? compactPath(inferredTarget)
        : producedArtifact
          ? compactPath(producedArtifact)
          : undefined;
      const isTestFile = Boolean(target && TEST_FILE_RE.test(target));
      const verb =
        inferredAction === 'write'
          ? 'Wrote'
          : inferredAction === 'mkdir'
            ? 'Created folder'
            : inferredAction === 'copy'
              ? 'Copied'
              : 'Edited';
      return {
        kind: 'edit',
        groupKey: isTestFile ? 'edit:test' : 'edit',
        singleTitle: target ? `${verb} ${target}` : entry.summary || 'Updated workspace files',
        ...(target ? { target } : {}),
      };
    }
    const target = inferredTarget ? compactPath(inferredTarget) : undefined;
    if (inferredAction === 'list') {
      return {
        kind: 'read',
        groupKey: 'read',
        singleTitle: target ? `Listed ${target}` : 'Browsed workspace files',
        ...(target ? { target } : {}),
      };
    }
    return {
      kind: 'read',
      groupKey: 'read',
      singleTitle: target ? `Read ${target}` : 'Read workspace file',
      ...(target ? { target } : {}),
    };
  }

  if (tool === 'shell_exec') {
    const cmd = (entry.command || (typeof input?.command === 'string' ? input.command : '')).trim();
    if (SHELL_SEARCH_RE.test(cmd)) {
      const matchCount = countSearchMatches(entry.outputTail, entry.exitCode);
      const title =
        typeof matchCount === 'number'
          ? matchCount === 0
            ? 'Searched files (no matches)'
            : `Found ${matchCount} match${matchCount === 1 ? '' : 'es'}`
          : 'Searched files';
      return {
        kind: 'search',
        groupKey: 'search',
        singleTitle: title,
        ...(typeof matchCount === 'number' ? { matchCount } : {}),
      };
    }
    if (SHELL_TEST_RE.test(cmd)) {
      const { passed, failed } = parseShellTestOutcome(entry.outputTail);
      let title = 'Ran tests & checks';
      if (entry.status === 'running') {
        title = 'Running tests & checks';
      } else if (typeof passed === 'number' && (!failed || failed === 0) && entry.exitCode === 0) {
        title = `Tests passed (${passed})`;
      } else if (typeof failed === 'number' && failed > 0) {
        title = `Tests failed (${failed} failed)`;
      } else if (entry.exitCode === 0) {
        title = /\bbuild\b|\btsc\b|typecheck/i.test(cmd) ? 'Build & typecheck passed' : 'Tests passed';
      } else if (typeof entry.exitCode === 'number' && entry.exitCode !== 0) {
        title = /\bbuild\b|\btsc\b|typecheck/i.test(cmd) ? 'Build check failed' : 'Tests failed';
      }
      return {
        kind: 'test',
        groupKey: 'test',
        singleTitle: title,
        ...(typeof passed === 'number' ? { testPassed: passed } : {}),
        ...(typeof failed === 'number' ? { testFailed: failed } : {}),
      };
    }
    if (SHELL_READ_RE.test(cmd) && !producedArtifact) {
      return {
        kind: 'read',
        groupKey: 'read',
        singleTitle: /^\s*git\s+/i.test(cmd) ? 'Checked git state' : 'Inspected files',
      };
    }
    const installMatch = SHELL_INSTALL_RE.exec(cmd);
    if (installMatch) {
      const pkg = installMatch[1].trim().split(/\s+/).slice(0, 2).join(' ');
      return {
        kind: 'run',
        groupKey: 'run:install',
        singleTitle: `Installed ${pkg}`,
        target: pkg,
      };
    }
    if (SHELL_GIT_WRITE_RE.test(cmd)) {
      return {
        kind: 'run',
        groupKey: 'run:git',
        singleTitle: 'Updated git repository',
      };
    }
    const scriptMatch = /\b(?:python3?|node|tsx|bash|sh)\s+([^\s"'`;&|]+)/i.exec(cmd);
    if (scriptMatch) {
      const scriptName = basename(scriptMatch[1]);
      if (producedArtifact) {
        return {
          kind: 'run',
          groupKey: 'run',
          singleTitle: `Ran ${scriptName} → ${basename(producedArtifact)}`,
          target: compactPath(producedArtifact),
        };
      }
      return {
        kind: 'run',
        groupKey: 'run',
        singleTitle: entry.status === 'running' ? `Running ${scriptName}` : `Ran ${scriptName}`,
        target: scriptName,
      };
    }
    if (producedArtifact) {
      return {
        kind: 'run',
        groupKey: 'run',
        singleTitle: `Generated ${basename(producedArtifact)}`,
        target: compactPath(producedArtifact),
      };
    }
    const firstToken = cmd.split(/\s+/)[0] || 'command';
    return {
      kind: 'run',
      groupKey: 'run',
      singleTitle: entry.status === 'running' ? `Running ${firstToken}` : `Ran ${firstToken}`,
      target: firstToken,
    };
  }

  if (tool === 'app_launch') {
    if (URL_RE.test(appArg)) {
      const host = extractUrlHost(appArg);
      return {
        kind: 'browse',
        groupKey: `browse:${host}`,
        singleTitle: `Opened ${host}`,
        target: host,
      };
    }
    const label = normalizeAppLabel(appArg || extra?.resultTitle || 'app');
    return {
      kind: label === 'Chromium' ? 'browse' : 'gui',
      groupKey: `${label === 'Chromium' ? 'browse' : 'gui'}:${label}`,
      singleTitle: `Opened ${label}`,
      target: label,
    };
  }

  if (tool === 'app_window') {
    if (action === 'navigate' && urlArg) {
      const host = extractUrlHost(urlArg);
      return {
        kind: 'browse',
        groupKey: `browse:${host}`,
        singleTitle: `Opened ${host}`,
        target: host,
      };
    }
    const label = normalizeAppLabel(appArg || extra?.activeApp || 'Desktop');
    return {
      kind: 'gui',
      groupKey: `gui:${label}`,
      singleTitle:
        action === 'close'
          ? `Closed ${label}`
          : action === 'bounds' || action === 'maximize' || action === 'resize' || action === 'move'
            ? `Arranged ${label} window`
            : `Switched to ${label}`,
      target: label,
      absorbIntoGui: true,
    };
  }

  if (tool === 'ui_act' || tool === 'ui_pointer' || tool === 'ui_type' || isScreenshotTool) {
    if (tool === 'ui_act' && action === 'navigate' && urlArg) {
      const host = extractUrlHost(urlArg);
      return {
        kind: 'browse',
        groupKey: `browse:${host}`,
        singleTitle: `Navigated to ${host}`,
        target: host,
      };
    }
    const label = normalizeAppLabel(appArg || extra?.activeApp || 'Desktop');
    if (isScreenshotTool) {
      return {
        kind: 'gui',
        groupKey: `gui:${label}`,
        singleTitle: label === 'Desktop' ? 'Captured screen snapshot' : `Inspected ${label} screen`,
        target: label,
        absorbIntoGui: true,
      };
    }
    if (producedArtifact) {
      return {
        kind: 'gui',
        groupKey: `gui:${label}`,
        singleTitle: `Saved ${basename(producedArtifact)} in ${label}`,
        target: compactPath(producedArtifact),
      };
    }
    if (tool === 'ui_pointer' && action === 'stroke') {
      const count = typeof entry.strokeCount === 'number' && entry.strokeCount > 0 ? entry.strokeCount : 1;
      return {
        kind: 'gui',
        groupKey: `gui:${label}`,
        singleTitle: `Drew ${count} stroke${count === 1 ? '' : 's'} in ${label}`,
        target: label,
      };
    }
    if (tool === 'ui_type') {
      return {
        kind: 'gui',
        groupKey: `gui:${label}`,
        singleTitle: label === 'Desktop' ? 'Entered text' : `Entered text in ${label}`,
        target: label,
      };
    }
    if (queryArg) {
      return {
        kind: 'gui',
        groupKey: `gui:${label}`,
        singleTitle: `${action === 'fill' ? 'Filled' : 'Clicked'} "${queryArg.slice(0, 28)}"`,
        target: label,
      };
    }
    return {
      kind: 'gui',
      groupKey: `gui:${label}`,
      singleTitle: label === 'Desktop' ? 'Interacted with desktop UI' : `Interacted with ${label}`,
      target: label,
    };
  }

  if (tool === 'ui_wait') {
    return {
      kind: 'wait',
      groupKey: 'wait',
      singleTitle: 'Waited for UI to settle',
      absorbIntoGui: true,
    };
  }

  const toolName: string = tool;
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'patch_file') {
    const rawTarget =
      (typeof input?.path === 'string' && input.path.trim()) ||
      (typeof input?.file_path === 'string' && input.file_path.trim()) ||
      producedArtifact ||
      '';
    const base = rawTarget ? basename(rawTarget) : '';
    const isTestFile = Boolean(rawTarget && TEST_FILE_RE.test(rawTarget));
    return {
      kind: 'edit',
      groupKey: isTestFile ? 'edit:test' : 'edit',
      singleTitle: base
        ? entry.status === 'running'
          ? `Updating ${base}`
          : toolName === 'write_file'
            ? `Wrote ${base}`
            : `Edited ${base}`
        : entry.status === 'running'
          ? 'Updating workspace files'
          : 'Updated workspace files',
      ...(base ? { target: base } : {}),
    };
  }

  if (
    toolName === 'read_file' ||
    toolName === 'glob_files' ||
    toolName === 'grep_files' ||
    toolName === 'list_dir'
  ) {
    const rawTarget =
      (typeof input?.path === 'string' && input.path.trim()) ||
      (typeof input?.pattern === 'string' && input.pattern.trim()) ||
      '';
    const base = rawTarget ? basename(rawTarget) : '';
    const isSearch = toolName === 'glob_files' || toolName === 'grep_files';
    return {
      kind: isSearch ? 'search' : 'read',
      groupKey: isSearch ? 'search' : 'read',
      singleTitle: isSearch
        ? base
          ? `Searched ${base}`
          : 'Searched workspace'
        : base
          ? `Read ${base}`
          : 'Read workspace file',
      ...(base ? { target: base } : {}),
    };
  }

  if (tool === 'hi0_artifact_read') {
    return {
      kind: 'read',
      groupKey: 'artifact:read',
      singleTitle: input?.guide ? 'Prepared artifact runtime' : 'Inspected artifact',
    };
  }

  if (tool === 'hi0_artifact_publish') {
    const title = typeof input?.title === 'string' && input.title.trim() ? input.title.trim() : '';
    return {
      kind: 'custom',
      groupKey: 'artifact:publish',
      singleTitle: title
        ? entry.status === 'running'
          ? `Publishing ${title}`
          : `Published ${title}`
        : entry.status === 'running'
          ? 'Publishing artifact'
          : 'Updated artifact',
    };
  }

  if (tool === 'hi0_artifact_check') {
    return {
      kind: 'inspect',
      groupKey: 'artifact:check',
      singleTitle:
        entry.status === 'running' ? 'Verifying artifact visuals' : 'Verified artifact visuals',
    };
  }

  if ((tool as string) === 'hi0_artifact_data_read') {
    return {
      kind: 'inspect',
      groupKey: 'artifact:data:read',
      singleTitle:
        entry.status === 'running' ? 'Reading artifact data' : 'Read artifact data',
    };
  }

  if (tool === 'hi0_artifact_data') {
    return {
      kind: 'edit',
      groupKey: 'artifact:data',
      singleTitle: 'Updated artifact data',
    };
  }

  if (tool === 'app_list' || tool === 'ui_observe') {
    const label = appArg ? normalizeAppLabel(appArg) : undefined;
    return {
      kind: 'inspect',
      groupKey: 'inspect',
      singleTitle: tool === 'app_list' ? 'Checked active apps' : label ? `Inspected ${label}` : 'Inspected screen elements',
      ...(label ? { target: label } : {}),
      absorbIntoGui: true,
    };
  }

  return {
    kind: 'run',
    groupKey: 'run',
    singleTitle: entry.summary || tool,
  };
}

/**
 * Build a human-readable aggregated phase headline when multiple L4 steps fold into one L3 phase.
 */
export function formatCoalescedPhaseTitle(
  phase: Pick<VisualTracePhase, 'kind' | 'groupKey' | 'stepCount' | 'targets' | 'outputs' | 'status' | 'title'>,
  latest: StepPhaseClassification,
): string {
  const n = phase.stepCount;
  const targetCount = phase.targets.length;

  if (n <= 1) {
    return latest.singleTitle;
  }

  if (phase.kind === 'read') {
    const count = targetCount > 0 ? targetCount : n;
    return phase.status === 'running'
      ? `Reading ${count} file${count === 1 ? '' : 's'}`
      : `Read ${count} file${count === 1 ? '' : 's'}`;
  }

  if (phase.kind === 'edit') {
    const count = targetCount > 0 ? targetCount : n;
    if (phase.groupKey === 'edit:test') {
      return phase.status === 'running'
        ? `Updating ${count} test file${count === 1 ? '' : 's'}`
        : `Updated ${count} test file${count === 1 ? '' : 's'}`;
    }
    if (count === 1 && phase.targets[0]) {
      return phase.status === 'running'
        ? `Updating ${phase.targets[0]}`
        : `Edited ${phase.targets[0]}`;
    }
    return phase.status === 'running'
      ? `Updating ${count} files`
      : `Updated ${count} files`;
  }

  if (phase.kind === 'search') {
    if (typeof latest.matchCount === 'number' && latest.matchCount > 0) {
      return `Found ${latest.matchCount} match${latest.matchCount === 1 ? '' : 'es'} (${n} searches)`;
    }
    return phase.status === 'running' ? `Searching codebase (${n})` : `Ran ${n} searches`;
  }

  if (phase.kind === 'test') {
    return latest.singleTitle;
  }

  if (phase.kind === 'browse') {
    const host = phase.targets[0];
    return host
      ? phase.status === 'running'
        ? `Browsing ${host} (${n} steps)`
        : `Browsed ${host} (${n} steps)`
      : `Browsed web (${n} steps)`;
  }

  if (phase.kind === 'gui') {
    const app = phase.targets[0];
    const lastOutput = phase.outputs[phase.outputs.length - 1];
    if (lastOutput && phase.status !== 'running') {
      return app && app !== 'Desktop'
        ? `Created ${basename(lastOutput)} in ${app}`
        : `Created ${basename(lastOutput)}`;
    }
    if (app && app !== 'Desktop') {
      return phase.status === 'running'
        ? `Working in ${app} (${n} steps)`
        : `Worked in ${app} (${n} steps)`;
    }
    return phase.status === 'running'
      ? `Interacting with desktop (${n} steps)`
      : `Completed ${n} desktop actions`;
  }

  if (phase.kind === 'inspect') {
    return phase.status === 'running' ? 'Inspecting workspace & UI' : `Inspected workspace (${n} checks)`;
  }

  if (phase.kind === 'run') {
    const lastOutput = phase.outputs[phase.outputs.length - 1];
    if (lastOutput && phase.status !== 'running') {
      return `Ran ${n} commands → ${basename(lastOutput)}`;
    }
    return phase.status === 'running' ? `Running commands (${n})` : `Ran ${n} commands`;
  }

  return latest.singleTitle || phase.title;
}

/**
 * Infer an initial semantic phase kind from a declared Code Mode `hi0.phase(title)` label
 * so phases do not all collapse to the generic terminal (`run`) icon before or without nested RPCs.
 */
export function inferPhaseKindFromTitle(rawTitle: string): VisualTracePhaseKind {
  const title = rawTitle.trim();
  if (!title) return 'run';
  if (/\b(takeover|human|login|sign\s*in|captcha|2fa|otp)\b|接管|人工|登录|验证码/i.test(title)) {
    return 'takeover';
  }
  if (/\b(click|scroll|drag|draw|fill|type|submit|canvas|press|hover)\b|点击|滚屏|滚动|拖拽|输入|填写|绘制|画板|切换标签/i.test(title)) {
    return 'gui';
  }
  if (/\b(https?:\/\/|github|hacker\s*news|trending|browser|chromium|webpage|website|navigate|url|web)\b|浏览|网页|网址|网站|热榜|访问|打开.*页|浏览器/i.test(title)) {
    return 'browse';
  }
  if (/\b(search|grep|find|query|lookup)\b|搜索|查找|检索|筛选/i.test(title)) {
    return 'search';
  }
  if (/\b(test|verify|validate|lint|typecheck|audit|pytest|unittest|vitest|jest)\b|测试|校验|验证|核验|审计/i.test(title)) {
    return 'test';
  }
  if (/\b(write|edit|create|build|generate|update|fix|patch|refactor|export|render|produce|save)\b|写入|编辑|生成|创建|修改|重构|修复|构建|制作|导出|渲染|保存/i.test(title)) {
    return 'edit';
  }
  if (/\b(read|list|workspace|folder|directory|files?)\b|读取|列出|文件|目录|工作区/i.test(title)) {
    return 'read';
  }
  if (/\b(observe|screenshot|snapshot|inspect|preview|view|status)\b|观察|截屏|截图|查看|预览|页面状态/i.test(title)) {
    return 'inspect';
  }
  if (/\b(wait|sleep|poll)\b|等待|轮询/i.test(title)) {
    return 'wait';
  }
  return 'run';
}

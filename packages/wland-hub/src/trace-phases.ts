import { basename } from 'node:path';
import type { ActivityEntry, ActivityToolName } from './activity.js';

export type VisualTracePhaseKind =
  | 'read'
  | 'search'
  | 'edit'
  | 'run'
  | 'test'
  | 'gui'
  | 'browse'
  | 'inspect'
  | 'wait'
  | 'takeover'
  | 'custom';

export interface VisualTracePlanStep {
  index: number;
  title: string;
  status: 'pending' | 'active' | 'done' | 'error';
}

export interface VisualTracePlan {
  steps: VisualTracePlanStep[];
  currentStepIndex: number;
  totalSteps: number;
}

export interface VisualTracePhase {
  id: string;
  index: number;
  kind: VisualTracePhaseKind;
  title: string;
  groupKey: string;
  source: 'declared' | 'coalesced';
  status: 'running' | 'ok' | 'error' | 'blocked';
  startedAt: number;
  finishedAt: number;
  elapsedMs: number;
  stepCount: number;
  stepSeqs: number[];
  targets: string[];
  outputs: string[];
  coverFrameFile?: string;
  userId?: string;
  client?: string;
}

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
const SHELL_INSTALL_RE =
  /^\s*(?:hi0-app\s+install|apt(?:-get)?\s+install|pip3?\s+install|npm\s+install|pnpm\s+add)\s+([^\n;&|]+)/i;
const SHELL_GIT_WRITE_RE = /^\s*git\s+(?:add|commit|push|checkout|switch|merge|rebase)\b/i;
const URL_RE = /^https?:\/\//i;
const TEMP_ARTIFACT_RE =
  /(?:^|\/)(?:\.~lock\.[^/]+#|\.DS_Store|thumbs\.db|[^/]+\.(?:tmp|swp|part))$/i;

export function isNoisePhaseArtifact(filePath: string): boolean {
  const clean = filePath.trim();
  if (!clean) return true;
  return TEMP_ARTIFACT_RE.test(clean);
}

function compactPath(raw: string): string {
  const clean = raw
    .replace(/^\/(?:workspace|host|projects)\//, '')
    .replace(/^\/+/, '')
    .trim();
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
    | 'tool'
    | 'summary'
    | 'command'
    | 'status'
    | 'exitCode'
    | 'outputTail'
    | 'savedPath'
    | 'workspaceDiff'
    | 'strokeCount'
  >,
  input?: Record<string, unknown>,
  extra?: { activeApp?: string; resultTitle?: string; resultUrl?: string },
): StepPhaseClassification {
  const tool: ActivityToolName = entry.tool;
  const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
  const pathArg = typeof input?.path === 'string' ? input.path.trim() : '';
  const appArg = typeof input?.app === 'string' ? input.app.trim() : '';
  const urlArg = typeof input?.url === 'string' ? input.url.trim() : '';
  const queryArg = typeof input?.query === 'string' ? input.query.trim() : '';
  const isScreenshotTool = tool === 'ui_screenshot' || (tool as string) === 'hi0_screenshot';
  const rawCandidate = isScreenshotTool
    ? undefined
    : entry.savedPath || entry.workspaceDiff?.find((p) => !isNoisePhaseArtifact(p));
  const producedArtifact =
    rawCandidate && !isNoisePhaseArtifact(rawCandidate) ? rawCandidate : undefined;

  if ((tool as string) === 'hi0_execute') {
    const lang = typeof input?.language === 'string' ? input.language.trim().toLowerCase() : 'code';
    const customTitle =
      typeof input?.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 64) : '';
    const label =
      lang === 'python' ? 'Python' : lang === 'javascript' || lang === 'js' ? 'JavaScript' : 'Code';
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
      singleTitle: queryArg
        ? `Searched capabilities (${queryArg.slice(0, 24)})`
        : 'Checked space status',
      absorbIntoGui: true,
    };
  }

  if (tool === 'human_takeover') {
    const kind =
      typeof input?.kind === 'string' && input.kind.trim() ? input.kind.trim() : 'review';
    return {
      kind: 'takeover',
      groupKey: `takeover:${kind}`,
      singleTitle: `Waiting for human (${kind})`,
    };
  }

  if (tool === 'workspace_files') {
    if (action === 'edit' || action === 'write' || action === 'mkdir' || action === 'copy') {
      const target = pathArg
        ? compactPath(pathArg)
        : producedArtifact
          ? compactPath(producedArtifact)
          : undefined;
      const isTestFile = Boolean(target && TEST_FILE_RE.test(target));
      const verb =
        action === 'write'
          ? 'Wrote'
          : action === 'mkdir'
            ? 'Created folder'
            : action === 'copy'
              ? 'Copied'
              : 'Edited';
      return {
        kind: 'edit',
        groupKey: isTestFile ? 'edit:test' : 'edit',
        singleTitle: target ? `${verb} ${target}` : entry.summary || 'Updated workspace files',
        ...(target ? { target } : {}),
      };
    }
    const target = pathArg ? compactPath(pathArg) : undefined;
    if (action === 'list') {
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
        title = /\bbuild\b|\btsc\b|typecheck/i.test(cmd)
          ? 'Build & typecheck passed'
          : 'Tests passed';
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
      const count =
        typeof entry.strokeCount === 'number' && entry.strokeCount > 0 ? entry.strokeCount : 1;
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

  if (tool === 'app_list' || tool === 'ui_observe') {
    const label = appArg ? normalizeAppLabel(appArg) : undefined;
    return {
      kind: 'inspect',
      groupKey: 'inspect',
      singleTitle:
        tool === 'app_list'
          ? 'Checked active apps'
          : label
            ? `Inspected ${label}`
            : 'Inspected screen elements',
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
  phase: Pick<
    VisualTracePhase,
    'kind' | 'groupKey' | 'stepCount' | 'targets' | 'outputs' | 'status' | 'title'
  >,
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
    return phase.status === 'running' ? `Updating ${count} files` : `Updated ${count} files`;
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
    return phase.status === 'running'
      ? 'Inspecting workspace & UI'
      : `Inspected workspace (${n} checks)`;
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
 * Initialize or update an L2 Turn's structured Plan checklist from `declare` JSON.
 */
export function applyPlanUpdate(
  existing: VisualTracePlan | undefined,
  opts: {
    plan?: readonly string[];
    stepIndex?: number;
    totalSteps?: number;
    phaseTitle?: string;
  },
): VisualTracePlan | undefined {
  let steps: VisualTracePlanStep[];
  let currentStepIndex: number;

  if (opts.plan && opts.plan.length > 0) {
    const requestedIdx =
      typeof opts.stepIndex === 'number' && Number.isFinite(opts.stepIndex)
        ? Math.max(1, Math.min(Math.round(opts.stepIndex), opts.plan.length))
        : 1;
    steps = opts.plan.map((title, idx) => ({
      index: idx + 1,
      title,
      status: idx + 1 < requestedIdx ? 'done' : idx + 1 === requestedIdx ? 'active' : 'pending',
    }));
    currentStepIndex = requestedIdx;
  } else if (existing && existing.steps.length > 0) {
    steps = existing.steps.map((s) => ({ ...s }));
    const total = Math.max(
      steps.length,
      typeof opts.totalSteps === 'number' && Number.isFinite(opts.totalSteps)
        ? Math.min(12, Math.max(1, Math.round(opts.totalSteps)))
        : steps.length,
    );
    while (steps.length < total) {
      steps.push({ index: steps.length + 1, title: `Step ${steps.length + 1}`, status: 'pending' });
    }
    currentStepIndex =
      typeof opts.stepIndex === 'number' && Number.isFinite(opts.stepIndex)
        ? Math.max(1, Math.min(Math.round(opts.stepIndex), steps.length))
        : existing.currentStepIndex;
    for (const s of steps) {
      if (s.index < currentStepIndex) {
        if (s.status !== 'error') s.status = 'done';
      } else if (s.index === currentStepIndex) {
        s.status = 'active';
        if (opts.phaseTitle) s.title = opts.phaseTitle;
      } else {
        s.status = 'pending';
      }
    }
  } else if (
    typeof opts.totalSteps === 'number' &&
    Number.isFinite(opts.totalSteps) &&
    opts.totalSteps >= 1
  ) {
    const total = Math.min(12, Math.max(1, Math.round(opts.totalSteps)));
    const idx =
      typeof opts.stepIndex === 'number' && Number.isFinite(opts.stepIndex)
        ? Math.max(1, Math.min(Math.round(opts.stepIndex), total))
        : 1;
    steps = Array.from({ length: total }, (_, i) => ({
      index: i + 1,
      title: i + 1 === idx && opts.phaseTitle ? opts.phaseTitle : `Step ${i + 1}`,
      status: i + 1 < idx ? 'done' : i + 1 === idx ? 'active' : 'pending',
    }));
    currentStepIndex = idx;
  } else {
    return existing;
  }

  return {
    steps,
    currentStepIndex,
    totalSteps: steps.length,
  };
}

export function finalizePlanOnTurnEnd(
  plan: VisualTracePlan | undefined,
  turnStatus: 'ok' | 'error' | 'blocked',
): void {
  if (!plan) return;
  for (const s of plan.steps) {
    if (s.status === 'active') {
      s.status = turnStatus === 'error' ? 'error' : 'done';
    }
  }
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
  if (
    /\b(click|scroll|drag|draw|fill|type|submit|canvas|press|hover)\b|点击|滚屏|滚动|拖拽|输入|填写|绘制|画板|切换标签/i.test(
      title,
    )
  ) {
    return 'gui';
  }
  if (
    /\b(https?:\/\/|github|hacker\s*news|trending|browser|chromium|webpage|website|navigate|url|web)\b|浏览|网页|网址|网站|热榜|访问|打开.*页|浏览器/i.test(
      title,
    )
  ) {
    return 'browse';
  }
  if (/\b(search|grep|find|query|lookup)\b|搜索|查找|检索|筛选/i.test(title)) {
    return 'search';
  }
  if (
    /\b(test|verify|validate|lint|typecheck|audit|pytest|unittest|vitest|jest)\b|测试|校验|验证|核验|审计/i.test(
      title,
    )
  ) {
    return 'test';
  }
  if (
    /\b(write|edit|create|build|generate|update|fix|patch|refactor|export|render|produce|save)\b|写入|编辑|生成|创建|修改|重构|修复|构建|制作|导出|渲染|保存/i.test(
      title,
    )
  ) {
    return 'edit';
  }
  if (/\b(read|list|workspace|folder|directory|files?)\b|读取|列出|文件|目录|工作区/i.test(title)) {
    return 'read';
  }
  if (
    /\b(observe|screenshot|snapshot|inspect|preview|view|status)\b|观察|截屏|截图|查看|预览|页面状态/i.test(
      title,
    )
  ) {
    return 'inspect';
  }
  if (/\b(wait|sleep|poll)\b|等待|轮询/i.test(title)) {
    return 'wait';
  }
  return 'run';
}

const STRONG_ACTION_PHASE_KINDS = new Set<VisualTracePhaseKind>([
  'browse',
  'gui',
  'edit',
  'test',
  'takeover',
]);

/**
 * Promote a declared phase's `kind` using real executed nested RPCs (ground truth) while
 * preserving title-inferred semantic kinds when only a generic `hi0_execute` (`run`) wrapper closes.
 */
export function resolveDeclaredPhaseKind(
  currentKind: VisualTracePhaseKind,
  stepKind: VisualTracePhaseKind,
  existingSteps: number,
): VisualTracePhaseKind {
  if (stepKind === 'run' || stepKind === 'wait' || stepKind === 'custom') {
    return currentKind;
  }
  if (existingSteps === 0 || currentKind === 'run' || currentKind === 'custom') {
    return stepKind;
  }
  if (
    (currentKind === 'inspect' || currentKind === 'read') &&
    STRONG_ACTION_PHASE_KINDS.has(stepKind)
  ) {
    return stepKind;
  }
  return currentKind;
}

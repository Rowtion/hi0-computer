#!/usr/bin/env node
/**
 * Hi0 Computer — Layer 2 Black-Box External Agent QA Harness (`pnpm verify:fx`)
 *
 * Uses Vercel Labs `fx` (`fx ask --json`) inside a completely empty temporary workspace
 * directory with ONLY the standard Hi0 MCP server mounted (zero Hi0 source code, zero
 * AGENTS.md/DESIGN.md leakage) to validate real external-agent reliability against a live
 * running Hi0 Computer instance.
 *
 * Usage:
 *   pnpm verify:fx                           # Run default black-box scenarios (s1,s2,s4)
 *   pnpm verify:fx --all                     # Run all 4 scenarios including sudo apt-get (s3)
 *   pnpm verify:fx --scenario s1,s2          # Run selected scenario IDs
 *   pnpm verify:fx --dry-run                 # Verify fx + Hi0 MCP tool handshake only (0 tokens)
 *   pnpm verify:fx --model <id> --effort low # Override fx model / reasoning effort
 *   pnpm verify:fx --keep-tmp                # Preserve temp workspace & report dir after run
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    hubUrl: (process.env.HI0_HUB_URL || 'http://127.0.0.1:17700').replace(/\/+$/, ''),
    scenarios: ['s1', 's2', 's4'],
    all: false,
    dryRun: false,
    keepTmp: false,
    model: process.env.HI0_FX_MODEL || '',
    provider: process.env.HI0_FX_PROVIDER || '',
    effort: process.env.HI0_FX_EFFORT || 'medium',
    timeoutSec: Number(process.env.HI0_FX_TIMEOUT_SEC || 240),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') opts.all = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--keep-tmp') opts.keepTmp = true;
    else if (a === '--hub-url' && argv[i + 1]) opts.hubUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--scenario' && argv[i + 1]) {
      opts.scenarios = argv[++i]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (a === '--effort' && argv[i + 1]) opts.effort = argv[++i];
    else if (a === '--timeout' && argv[i + 1]) opts.timeoutSec = Number(argv[++i]) || 240;
  }
  if (opts.all) opts.scenarios = ['s1', 's2', 's3', 's4'];
  return opts;
}

function resolveHi0DataDir() {
  if (process.env.HI0_DATA_DIR?.trim()) return resolve(process.env.HI0_DATA_DIR.trim());
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Hi0');
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'Hi0');
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'hi0');
}

function resolveFxBinary() {
  const fromPath = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['fx'], {
    encoding: 'utf8',
  });
  if (fromPath.status === 0 && fromPath.stdout.trim()) {
    return fromPath.stdout.trim().split(/\r?\n/)[0];
  }
  const fallback = join(homedir(), '.local', 'bin', 'fx');
  if (existsSync(fallback)) return fallback;
  throw new Error('`fx` binary not found in PATH or ~/.local/bin/fx. Install from https://fx.sh');
}

function resolveAuthAndSpace(dataDir) {
  let spaceDir = process.env.HI0_WORKSPACE_DIR?.trim() || '';
  const spaceFile = join(dataDir, 'space.json');
  if (!spaceDir && existsSync(spaceFile)) {
    try {
      const parsed = JSON.parse(readFileSync(spaceFile, 'utf8'));
      if (typeof parsed.spaceDir === 'string' && parsed.spaceDir.trim()) {
        spaceDir = parsed.spaceDir.trim();
      }
    } catch {
      // Ignore malformed space.json
    }
  }

  let token = (process.env.HI0_FX_TOKEN || process.env.HI0_TOKEN || '').trim();
  let userId = (process.env.HI0_FX_USER || process.env.HI0_USER || '').trim();

  if (!token) {
    const usersFile = join(dataDir, 'users.json');
    if (existsSync(usersFile)) {
      const raw = JSON.parse(readFileSync(usersFile, 'utf8'));
      const users = Array.isArray(raw?.users) ? raw.users : [];
      const enabled = users.filter((u) => u && u.enabled !== false && !u.readonly && typeof u.token === 'string' && u.token.trim());
      const preferredOrder = ['fx-qa', 'custom-agent', 'codex', 'antigravity', 'admin'];
      let chosen = null;
      for (const pref of preferredOrder) {
        chosen = enabled.find((u) => u.id === pref) || null;
        if (chosen) break;
      }
      chosen = chosen || enabled[0] || null;
      if (chosen) {
        token = chosen.token.trim();
        userId = userId || chosen.id;
      }
    }
  }

  if (!token) {
    throw new Error(
      `No Hi0 agent token found. Set HI0_TOKEN or connect at least one agent in Hi0 (${dataDir}/users.json).`,
    );
  }
  return { token, userId: userId || 'fx-qa', spaceDir };
}

function isValidPng(filePath) {
  if (!existsSync(filePath)) return false;
  const buf = readFileSync(filePath);
  return (
    buf.length > 1024 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

function isValidXlsxWithFormula(filePath) {
  if (!existsSync(filePath)) return false;
  const buf = readFileSync(filePath);
  if (buf.length < 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
  const check = spawnSync(
    'python3',
    [
      '-c',
      'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); xml="".join(z.read(n).decode("utf-8","ignore") for n in z.namelist() if n.startswith("xl/worksheets/") and n.endswith(".xml")); print("HAS_FORMULA" if "<f>" in xml or "<f " in xml else "NO_FORMULA")',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  return check.status === 0 && check.stdout.includes('HAS_FORMULA');
}

function buildScenarios(runTag) {
  return {
    s1: {
      id: 's1',
      name: 'Live Web Research + Interactive HTML Dashboard',
      prompt: [
        'Use the `hi0` MCP server (Hi0 Computer) exclusively — do NOT create files in the local host workspace.',
        `Task: Fetch the current top 5 stories from Hacker News (https://hacker-news.firebaseio.com/v0/topstories.json or https://news.ycombinator.com), render a clean PNG comparison chart to /workspace/out/${runTag}-s1/chart.png, save the structured items to /workspace/out/${runTag}-s1/data.json, and build an interactive HTML dashboard at /workspace/out/${runTag}-s1/index.html that displays ./chart.png and lets users sort/filter items.`,
        `Open /workspace/out/${runTag}-s1/index.html in Hi0's Chromium browser, click one interactive filter/sort button to verify it works, and deliver /workspace/out/${runTag}-s1/index.html via hi0.deliver().`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify(spaceDir) {
        const htmlPath = join(spaceDir, 'out', `${runTag}-s1`, 'index.html');
        const pngPath = join(spaceDir, 'out', `${runTag}-s1`, 'chart.png');
        const htmlOk = existsSync(htmlPath) && statSync(htmlPath).size > 800;
        const pngOk = isValidPng(pngPath);
        return {
          ok: htmlOk && pngOk,
          detail: `index.html=${htmlOk ? `${statSync(htmlPath).size}B` : 'missing'}, chart.png=${pngOk ? `${statSync(pngPath).size}B` : 'missing/invalid'}`,
        };
      },
    },
    s2: {
      id: 's2',
      name: 'Container Network + uv Formula Excel Workbook',
      prompt: [
        'Use the `hi0` MCP server (Hi0 Computer) exclusively — do NOT create files in the local host workspace.',
        `Task: Inside the Hi0 container (relying only on default container network/proxy, no manual proxy workarounds), use Python/uv (e.g. \`uv run --with openpyxl\`) to build a clean Q1-Q4 SaaS revenue workbook at /workspace/out/${runTag}-s2/saas_model.xlsx with real Excel =SUM(...) formulas and formatted headers, and deliver it via hi0.deliver().`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify(spaceDir) {
        const xlsxPath = join(spaceDir, 'out', `${runTag}-s2`, 'saas_model.xlsx');
        const ok = isValidXlsxWithFormula(xlsxPath);
        return {
          ok,
          detail: ok ? `saas_model.xlsx=${statSync(xlsxPath).size}B (valid XLSX + formulas)` : 'missing or lacks <f> formulas',
        };
      },
    },
    s3: {
      id: 's3',
      name: 'Passwordless sudo apt-get Install + Diagram Render',
      prompt: [
        'Use the `hi0` MCP server (Hi0 Computer) exclusively — do NOT create files in the local host workspace.',
        `Task: Inside the Hi0 container, install \`graphviz\` via passwordless \`sudo apt-get update && sudo apt-get install -y graphviz\` (if \`dot\` is not already installed), render a clean architecture diagram PNG to /workspace/out/${runTag}-s3/architecture.png using \`dot -Tpng\`, and deliver it via hi0.deliver().`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify(spaceDir) {
        const pngPath = join(spaceDir, 'out', `${runTag}-s3`, 'architecture.png');
        const ok = isValidPng(pngPath);
        return {
          ok,
          detail: ok ? `architecture.png=${statSync(pngPath).size}B (valid PNG)` : 'missing or invalid PNG',
        };
      },
    },
    s4: {
      id: 's4',
      name: 'Multi-Step Session Hygiene + Markdown Brief',
      prompt: [
        'Use the `hi0` MCP server (Hi0 Computer) exclusively — do NOT create files in the local host workspace.',
        `Task: First call hi0_search with declare={action:"new_session", sessionTitle:"FX QA Brief"} to inspect the Hi0 Computer environment (CPU/memory/apps). Then call hi0_execute to write a concise Markdown system summary report to /workspace/out/${runTag}-s4/system_brief.md using at least two hi0.phase(...) milestones and deliver it via hi0.deliver().`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify(spaceDir) {
        const mdPath = join(spaceDir, 'out', `${runTag}-s4`, 'system_brief.md');
        const ok = existsSync(mdPath) && statSync(mdPath).size > 200;
        return {
          ok,
          detail: ok ? `system_brief.md=${statSync(mdPath).size}B` : 'missing or too short',
        };
      },
    },
  };
}

function runFx(fxBin, fxArgs, cwd, timeoutMs) {
  return spawnSync(fxBin, fxArgs, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fxBin = resolveFxBinary();
  const stdioEntry = join(ROOT, 'packages', 'mcp-server', 'dist', 'stdio.js');
  if (!existsSync(stdioEntry)) {
    throw new Error(`Missing ${stdioEntry}. Run \`pnpm build\` first.`);
  }

  const healthRes = await fetch(`${opts.hubUrl}/api/health`).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    throw new Error(`Hi0 Hub is not reachable at ${opts.hubUrl}. Launch Hi0 Computer first.`);
  }

  const dataDir = resolveHi0DataDir();
  const { token, userId, spaceDir } = resolveAuthAndSpace(dataDir);
  if (!spaceDir && !opts.dryRun) {
    throw new Error(`Could not resolve Hi0 Space directory from ${dataDir}/space.json or HI0_WORKSPACE_DIR.`);
  }

  const runTag = `fx-qa-${Date.now().toString(36)}`;
  const qaDir = mkdtempSync(join(tmpdir(), `hi0-${runTag}-`));
  chmodSync(qaDir, 0o700);
  const mcpConfigPath = join(qaDir, '.mcp.json');

  console.log(`\nHi0 Computer · Layer 2 Black-Box QA via fx`);
  console.log(`  Hub:       ${opts.hubUrl}`);
  console.log(`  User:      ${userId}`);
  console.log(`  Workspace: ${qaDir} (isolated empty dir, zero Hi0 source)`);
  if (spaceDir) console.log(`  Space dir: ${spaceDir}`);

  try {
    const mcpConfig = {
      mcpServers: {
        hi0: {
          command: process.execPath,
          args: [stdioEntry],
          env: {
            HI0_HUB_URL: opts.hubUrl,
            HI0_USER: userId,
            HI0_TOKEN: token,
          },
        },
      },
    };
    writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 });

    const approve = runFx(fxBin, ['mcp', 'approve', 'hi0'], qaDir, 15_000);
    if (approve.status !== 0) {
      throw new Error(`fx mcp approve hi0 failed: ${(approve.stderr || approve.stdout || '').trim()}`);
    }

    const show = runFx(fxBin, ['mcp', 'show', 'hi0', '--json'], qaDir, 20_000);
    if (show.status !== 0) {
      throw new Error(`fx mcp show hi0 failed: ${(show.stderr || show.stdout || '').trim()}`);
    }
    const mcpInfo = JSON.parse(show.stdout);
    const toolNames = Array.isArray(mcpInfo.tools)
      ? mcpInfo.tools.map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean)
      : [];
    const expectedTools = ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'];
    for (const reqTool of expectedTools) {
      if (!toolNames.includes(reqTool)) {
        throw new Error(`Expected MCP tool "${reqTool}" in fx mcp show, got: [${toolNames.join(', ')}]`);
      }
    }
    console.log(`  MCP tools: ${toolNames.join(', ')} (verified)\n`);

    if (opts.dryRun) {
      console.log('Dry-run passed: fx connected cleanly to Hi0 MCP with all 4 Code Mode tools.');
      return;
    }

    const catalog = buildScenarios(runTag);
    const selected = opts.scenarios.map((id) => {
      if (!catalog[id]) throw new Error(`Unknown scenario "${id}". Valid: ${Object.keys(catalog).join(', ')}`);
      return catalog[id];
    });

    const records = [];
    for (const sc of selected) {
      console.log(`Running [${sc.id}] ${sc.name}...`);
      const started = Date.now();
      const fxArgs = [
        'ask',
        '--full-access',
        '--no-save',
        '--no-color',
        '--json',
        '--timeout',
        String(opts.timeoutSec),
      ];
      if (opts.provider) fxArgs.push('--provider', opts.provider);
      if (opts.model) fxArgs.push('--model', opts.model);
      if (opts.effort) fxArgs.push('--effort', opts.effort);
      fxArgs.push('--', sc.prompt);

      const proc = runFx(fxBin, fxArgs, qaDir, (opts.timeoutSec + 60) * 1000);
      const elapsedMs = Date.now() - started;

      let parsed = null;
      try {
        parsed = JSON.parse(proc.stdout || '{}');
      } catch {
        parsed = null;
      }

      const verify = sc.verify(spaceDir);
      const ok = proc.status === 0 && verify.ok;
      const usage = parsed?.usage || {};
      const record = {
        id: sc.id,
        name: sc.name,
        ok,
        exitCode: proc.status,
        elapsedSec: Number((elapsedMs / 1000).toFixed(1)),
        inputTokens: usage.input_tokens ?? null,
        outputTokens: usage.output_tokens ?? null,
        verifyDetail: verify.detail,
        error: ok ? null : (proc.stderr || parsed?.error || `exit=${proc.status}`).trim().slice(0, 400),
      };
      records.push(record);
      console.log(
        `  ${ok ? 'PASS' : 'FAIL'}  [${sc.id}] ${record.elapsedSec}s · ${verify.detail}` +
          (record.inputTokens != null ? ` · tokens=${record.inputTokens}in/${record.outputTokens}out` : ''),
      );
      if (!ok && record.error) {
        console.error(`        detail: ${record.error}`);
      }
    }

    const passed = records.filter((r) => r.ok).length;
    const reportLines = [
      `# Hi0 Computer Black-Box QA Report (${runTag})`,
      '',
      `- Date: ${new Date().toISOString()}`,
      `- Hub: ${opts.hubUrl}`,
      `- Pass: ${passed}/${records.length}`,
      '',
      '| ID | Scenario | Result | Elapsed | Tokens (in/out) | Artifact Check |',
      '|---|---|---|---:|---:|---|',
      ...records.map(
        (r) =>
          `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.elapsedSec}s | ${r.inputTokens ?? '-'}/${r.outputTokens ?? '-'} | ${r.verifyDetail} |`,
      ),
      '',
    ];

    const reportPath = join(tmpdir(), `hi0-${runTag}-report.md`);
    writeFileSync(reportPath, reportLines.join('\n'), 'utf8');
    console.log(`\nSummary: ${passed}/${records.length} passed`);
    console.log(`Report:  ${reportPath}`);

    if (passed !== records.length) {
      process.exitCode = 1;
    }
  } finally {
    try {
      rmSync(mcpConfigPath, { force: true });
    } catch {
      // Ignore
    }
    if (!opts.keepTmp) {
      rmSync(qaDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(`\n[verify:fx] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

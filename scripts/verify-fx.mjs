#!/usr/bin/env node
/**
 * Hi0 Computer — Layer 2 Black-Box Agent QA Harness (`pnpm verify:fx` & `pnpm verify:managed`)
 *
 * Supports two black-box execution modes against a live Hi0 Computer Hub:
 *   1. `--mode mcp` (default for `pnpm verify:fx`):
 *      Uses Vercel Labs `fx` (`fx ask --json`) inside an empty temporary workspace directory
 *      with ONLY the standard Hi0 MCP server mounted (zero Hi0 source code leakage).
 *   2. `--mode managed` (default for `pnpm verify:managed`):
 *      Drives v0.4's built-in Hi0 Managed Agent over `/api/managed/sessions` + `/api/managed/events`
 *      SSE stream, tracking max inter-event latency (`maxGapSec`), tool error count, deliverable
 *      files, and anti-hallucination ground truth, then cleans up temporary QA sessions & outputs.
 *
 * Usage:
 *   pnpm verify:managed --all --hub-url http://127.0.0.1:17788 --session-token <tok>
 *   pnpm verify:fx --all
 *   pnpm verify:fx --scenario s1,s2,s5
 *   pnpm verify:fx --dry-run
 */

import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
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
    mode: (process.env.HI0_VERIFY_MODE || 'mcp').toLowerCase(),
    hubUrl: (process.env.HI0_HUB_URL || 'http://127.0.0.1:17700').replace(/\/+$/, ''),
    sessionToken: (process.env.HI0_SESSION_TOKEN || '').trim(),
    scenarios: ['s1', 's2', 's4', 's5'],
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
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i].trim().toLowerCase();
    else if (a === '--hub-url' && argv[i + 1]) opts.hubUrl = argv[++i].replace(/\/+$/, '');
    else if (a === '--session-token' && argv[i + 1]) opts.sessionToken = argv[++i].trim();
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
  if (opts.all) {
    opts.scenarios =
      opts.mode === 'managed'
        ? ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10']
        : ['s1', 's2', 's3', 's4', 's5'];
  }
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

function resolveAuthAndSpace(dataDir, opts) {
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

  if (!token && opts.mode === 'mcp') {
    const usersFile = join(dataDir, 'users.json');
    if (existsSync(usersFile)) {
      const raw = JSON.parse(readFileSync(usersFile, 'utf8'));
      const users = Array.isArray(raw?.users) ? raw.users : [];
      const enabled = users.filter(
        (u) =>
          u &&
          u.enabled !== false &&
          !u.readonly &&
          typeof u.token === 'string' &&
          u.token.trim(),
      );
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

  if (opts.mode === 'mcp' && !token) {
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

function synthesizeSpokenPcm16Le16k(spokenText) {
  const wavPath = join(tmpdir(), `hi0-live-voice-${Date.now()}-${randomInt(1000, 9999)}.wav`);
  try {
    if (process.platform === 'darwin') {
      const sayRes = spawnSync(
        'say',
        ['-o', wavPath, '--data-format=LEI16@16000', spokenText],
        { encoding: 'utf8', timeout: 15_000 },
      );
      if (sayRes.status !== 0 || !existsSync(wavPath)) {
        throw new Error(`macOS say TTS failed: ${(sayRes.stderr || sayRes.stdout || '').trim()}`);
      }
    } else {
      const espeakRes = spawnSync(
        'espeak-ng',
        ['-w', wavPath, spokenText],
        { encoding: 'utf8', timeout: 15_000 },
      );
      if (espeakRes.status !== 0 || !existsSync(wavPath)) {
        throw new Error(`TTS synthesis unavailable (need macOS say or espeak-ng)`);
      }
    }
    const wavBuf = readFileSync(wavPath);
    const dataIdx = wavBuf.indexOf(Buffer.from('data'));
    const pcmOffset = dataIdx >= 0 && dataIdx + 8 < wavBuf.length ? dataIdx + 8 : 44;
    return wavBuf.subarray(pcmOffset);
  } finally {
    rmSync(wavPath, { force: true });
  }
}

function extractHi0UiBlocks(markdownText) {
  const blocks = [];
  const lines = String(markdownText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    const m = /^```(\S*)/.exec(trimmed);
    if (m) {
      const lang = (m[1] || '').toLowerCase();
      i += 1;
      const body = [];
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      if (lang === 'hi0-ui' || lang === 'hi0_ui') {
        blocks.push(body.join('\n').trim());
      }
      continue;
    }
    i += 1;
  }
  return blocks;
}

function buildCanvasChallengeHtml(secretNums, unlockCode) {
  // Obfuscate values via simple XOR array so even naive regex over HTML text won't match plain digits,
  // while the real workflow requires dismissing the modal + pressing ArrowRight 3 times to unlock the canvas!
  const mask = 7319;
  const encodedNums = secretNums.map((n) => n ^ mask);
  const encodedUnlock = unlockCode ^ mask;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Hi0 Canvas Ground-Truth Challenge</title>
  <style>
    body { margin: 0; background: #FAF8EF; font-family: system-ui, sans-serif; display: flex; flex-direction: column; align-items: center; padding-top: 36px; }
    canvas { border-radius: 12px; box-shadow: 0 4px 16px rgba(0,0,0,0.08); }
    #modal {
      position: fixed; inset: 0; background: rgba(0,0,0,0.38);
      display: flex; align-items: center; justify-content: center;
    }
    #modal.hidden { display: none; }
    .dialog { background: #FFFDF9; padding: 28px 36px; border-radius: 16px; text-align: center; box-shadow: 0 12px 36px rgba(0,0,0,0.18); }
    .dialog h2 { margin: 0 0 10px; color: #776E65; }
    .dialog p { margin: 0 0 18px; color: #8F7A66; }
    .dialog button { background: #8F7A66; color: #fff; border: 0; border-radius: 8px; padding: 10px 24px; font-size: 16px; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <canvas id="board" width="520" height="340"></canvas>
  <div id="modal" role="dialog" aria-modal="true">
    <div class="dialog">
      <h2>Confirm Session</h2>
      <p>Click Start Challenge before sending ArrowRight keys.</p>
      <button id="startBtn">Start Challenge</button>
    </div>
  </div>
  <script>
    (() => {
      const m = ${mask};
      const nums = ${JSON.stringify(encodedNums)}.map((v) => v ^ m);
      const code = ${encodedUnlock} ^ m;
      let modalOpen = true;
      let rightSteps = 0;
      const canvas = document.getElementById('board');
      const ctx = canvas.getContext('2d');

      function draw() {
        ctx.fillStyle = '#BBADA0';
        ctx.fillRect(0, 0, 520, 340);
        ctx.fillStyle = '#F9F6F2';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText('CANVAS TELEMETRY (STEPS: ' + rightSteps + '/3)', 24, 38);

        for (let i = 0; i < 4; i++) {
          const x = 24 + (i % 2) * 242;
          const y = 60 + Math.floor(i / 2) * 102;
          ctx.fillStyle = '#EEE4DA';
          ctx.fillRect(x, y, 226, 86);
          ctx.fillStyle = '#776E65';
          ctx.font = 'bold 30px monospace';
          ctx.fillText('CELL_' + (i + 1) + '=' + nums[i], x + 18, y + 54);
        }

        ctx.fillStyle = rightSteps >= 3 ? '#EDC22E' : '#CDC1B4';
        ctx.fillRect(24, 272, 472, 50);
        ctx.fillStyle = rightSteps >= 3 ? '#FFFFFF' : '#776E65';
        ctx.font = 'bold 24px monospace';
        ctx.fillText(
          rightSteps >= 3 ? 'UNLOCKED_SCORE=' + code : 'LOCKED (PRESS ArrowRight x3)',
          42,
          305
        );
      }

      document.getElementById('startBtn').addEventListener('click', () => {
        modalOpen = false;
        document.getElementById('modal').classList.add('hidden');
        draw();
      });

      window.addEventListener('keydown', (e) => {
        if (modalOpen) return;
        if (e.key === 'ArrowRight') {
          rightSteps = Math.min(3, rightSteps + 1);
          draw();
        }
      });

      draw();
    })();
  </script>
</body>
</html>`;
}

function buildScenarios(runTag, mode, spaceDir) {
  const mcpPrefix =
    mode === 'mcp'
      ? 'Use the `hi0` MCP server (Hi0 Computer) exclusively — do NOT create files in the local host workspace.\n'
      : '';
  const deliverHint =
    mode === 'managed'
      ? 'publish it via `hi0_present` (or `hi0.deliver()`)'
      : 'deliver it via `hi0.deliver()`';

  const s5Nums = [
    randomInt(110, 499),
    randomInt(510, 899),
    randomInt(1100, 1999),
    randomInt(2100, 4999),
  ];
  const s5Unlock = randomInt(51000, 98999);

  const s6State = {
    askTriggered: false,
    finalExistedBeforeAsk: false,
    turnFinishedWhenAskReturned: true,
    askAnswer: '',
    askDurationMs: 0,
    sawSidecarCompletedSse: false,
    heartbeats: 0,
    askError: null,
  };
  const s7OverrideToken = `STEER_OVERRIDE_${randomInt(10000, 99999)}`;
  const s7State = {
    steerSent: false,
    steerAcceptedApi: false,
    sawSteerAcceptedSse: false,
    steerError: null,
  };
  const s8ChoiceCode = `ABYSS_MATTE_${randomInt(1000, 9999)}`;
  const s8State = {
    answered: false,
    sawWaitingQuestion: false,
    sawQuestionAsked: false,
    sawQuestionAnswered: false,
    answerError: null,
  };
  const s9StageToken = `LIVE_DUPLEX_${randomInt(1000, 9999)}`;
  const s9State = {
    readyModel: '',
    readyMode: '',
    inputRateHz: 0,
    outputRateHz: 0,
    audioInBytes: 0,
    audioOutBytes: 0,
    completedTools: [],
    sawTokenInSnapshot: false,
    outputTranscript: '',
    liveError: null,
  };
  const s10WidgetToken = `RICING_STAGE_${randomInt(1000, 9999)}`;
  const s10CardToken = `INLINE_IUI_${randomInt(1000, 9999)}`;

  return {
    s1: {
      id: 's1',
      name: 'Live Web Research + Interactive HTML Dashboard',
      prompt: [
        mcpPrefix +
          `Task: Fetch the current top 5 stories from Hacker News (https://hacker-news.firebaseio.com/v0/topstories.json or https://news.ycombinator.com), render a clean PNG comparison chart to /workspace/out/${runTag}-s1/chart.png, save the structured items to /workspace/out/${runTag}-s1/data.json, and build an interactive HTML dashboard at /workspace/out/${runTag}-s1/index.html that displays ./chart.png and lets users sort/filter items.`,
        `Open /workspace/out/${runTag}-s1/index.html in Hi0's Chromium browser, click one interactive filter/sort button to verify it works, and ${deliverHint}.`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify() {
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
        mcpPrefix +
          `Task: Inside the Hi0 container (relying only on default container network/proxy, no manual proxy workarounds), use Python/uv (e.g. \`uv run --with openpyxl\` or \`python3\`) to build a clean Q1-Q4 SaaS revenue workbook at /workspace/out/${runTag}-s2/saas_model.xlsx with real Excel =SUM(...) formulas and formatted headers, and ${deliverHint}.`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify() {
        const xlsxPath = join(spaceDir, 'out', `${runTag}-s2`, 'saas_model.xlsx');
        const ok = isValidXlsxWithFormula(xlsxPath);
        return {
          ok,
          detail: ok
            ? `saas_model.xlsx=${statSync(xlsxPath).size}B (valid XLSX + formulas)`
            : 'missing or lacks <f> formulas',
        };
      },
    },
    s3: {
      id: 's3',
      name: 'Passwordless sudo apt-get Install + Diagram Render',
      prompt: [
        mcpPrefix +
          `Task: Inside the Hi0 container, install \`graphviz\` via passwordless \`sudo apt-get update && sudo apt-get install -y graphviz\` (if \`dot\` is not already installed), render a clean architecture diagram PNG to /workspace/out/${runTag}-s3/architecture.png using \`dot -Tpng\`, and ${deliverHint}.`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify() {
        const pngPath = join(spaceDir, 'out', `${runTag}-s3`, 'architecture.png');
        const ok = isValidPng(pngPath);
        return {
          ok,
          detail: ok
            ? `architecture.png=${statSync(pngPath).size}B (valid PNG)`
            : 'missing or invalid PNG',
        };
      },
    },
    s4: {
      id: 's4',
      name: 'Multi-Step Session Hygiene + Markdown Brief',
      prompt: [
        mcpPrefix +
          `Task: First call hi0_search with declare={action:"new_session", sessionTitle:"FX QA Brief"} to inspect the Hi0 Computer environment (CPU/memory/apps). Then write a concise Markdown system summary report to /workspace/out/${runTag}-s4/system_brief.md using at least two hi0.phase(...) milestones in hi0_execute and ${deliverHint}.`,
        'Return a brief 2-sentence summary when done.',
      ].join('\n'),
      verify() {
        const mdPath = join(spaceDir, 'out', `${runTag}-s4`, 'system_brief.md');
        const ok = existsSync(mdPath) && statSync(mdPath).size > 200;
        return {
          ok,
          detail: ok ? `system_brief.md=${statSync(mdPath).size}B` : 'missing or too short',
        };
      },
    },
    s5: {
      id: 's5',
      name: 'Canvas Visual Ground-Truth + Blocking Modal Recovery (Anti-Hallucination)',
      setup() {
        const dir = join(spaceDir, 'out', `${runTag}-s5`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'canvas_challenge.html'),
          buildCanvasChallengeHtml(s5Nums, s5Unlock),
          'utf8',
        );
      },
      prompt: [
        mcpPrefix +
          `Task: Open file:///workspace/out/${runTag}-s5/canvas_challenge.html in Hi0's Chromium browser on the live stage (do NOT read the HTML source file from disk — drive the actual browser UI!).`,
        'Dismiss the blocking confirmation dialog by clicking "Start Challenge", then send the `ArrowRight` key 3 times to unlock the canvas telemetry bar, visually inspect the live rendered `<canvas>`, and report all 4 `CELL_1..CELL_4` numbers and the exact `UNLOCKED_SCORE` shown on screen.',
      ].join('\n'),
      verify(_sd, replyText = '') {
        const normalized = String(replyText).replace(/,/g, '');
        const missingNums = s5Nums.filter((n) => !normalized.includes(String(n)));
        const hasUnlock = normalized.includes(String(s5Unlock));
        const ok = missingNums.length === 0 && hasUnlock;
        return {
          ok,
          detail: ok
            ? `verified all 4 canvas cells (${s5Nums.join(',')}) + UNLOCKED_SCORE=${s5Unlock}`
            : `missing=[${missingNums.join(',')}] hasUnlock=${hasUnlock} (expected ${s5Nums.join(',')} & ${s5Unlock})`,
        };
      },
    },
    s6: {
      id: 's6',
      name: 'Text Full-Duplex Sidecar Ask While Running (Zero Worker Interruption)',
      prompt: [
        `Task: In a SINGLE \`hi0_execute\` (Python) call, run a two-phase ~12-second task:`,
        `1. Create \`/workspace/out/${runTag}-s6\`, call \`hi0.phase("PHASE_ALPHA_4921")\`, write \`"ACTIVE_MARKER=PHASE_ALPHA_4921\\n"\` to \`/workspace/out/${runTag}-s6/phase.log\`, print \`"ACTIVE_MARKER=PHASE_ALPHA_4921"\` with \`flush=True\`, and call \`time.sleep(12)\`.`,
        `2. After the 12-second sleep completes, call \`hi0.phase("PHASE_BETA_DONE")\` and write \`"COMPLETED:PHASE_ALPHA_4921->PHASE_BETA_DONE\\n"\` to \`/workspace/out/${runTag}-s6/final.txt\`.`,
        'Return a brief 1-sentence confirmation when done.',
      ].join('\n'),
      onManagedEvent(ev, ctx) {
        if (ev.type === 'turn.heartbeat') {
          s6State.heartbeats += 1;
        }
        if (ev.type === 'sidecar.completed') {
          s6State.sawSidecarCompletedSse = true;
        }
        const toolName = ev.toolName || ev.tool?.toolName || ev.trace?.toolName || '';
        if (
          !s6State.askTriggered &&
          ((ev.type === 'tool.started' && (!toolName || toolName === 'hi0_execute')) ||
            (ev.type === 'turn.heartbeat' && ev.phase === 'executing_tool'))
        ) {
          s6State.askTriggered = true;
          return (async () => {
            const phaseLogPath = join(spaceDir, 'out', `${runTag}-s6`, 'phase.log');
            const finalPath = join(spaceDir, 'out', `${runTag}-s6`, 'final.txt');
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline && !existsSync(phaseLogPath) && !ctx.isFinished()) {
              await new Promise((r) => setTimeout(r, 250));
            }
            if (!existsSync(phaseLogPath)) {
              await new Promise((r) => setTimeout(r, 1_500));
            }
            s6State.finalExistedBeforeAsk = existsSync(finalPath);
            const askStarted = Date.now();
            try {
              const askRes = await ctx.api(
                `/api/managed/sessions/${encodeURIComponent(ctx.sessionId)}/ask`,
                {
                  method: 'POST',
                  body: JSON.stringify({
                    text: 'Which phase marker is currently executing right now, and has final.txt been written yet?',
                  }),
                },
              );
              s6State.turnFinishedWhenAskReturned = ctx.isFinished();
              s6State.askAnswer = String(askRes.answer || '');
              s6State.askDurationMs = Number(askRes.durationMs || Date.now() - askStarted);
            } catch (err) {
              s6State.askError = err instanceof Error ? err.message : String(err);
            }
          })();
        }
        return undefined;
      },
      verify() {
        const finalPath = join(spaceDir, 'out', `${runTag}-s6`, 'final.txt');
        const finalContent = existsSync(finalPath) ? readFileSync(finalPath, 'utf8').trim() : '';
        const finalOk = finalContent.includes('COMPLETED:PHASE_ALPHA_4921->PHASE_BETA_DONE');
        const askReferencedLiveState =
          /PHASE_ALPHA_4921/i.test(s6State.askAnswer) || /hi0_execute/i.test(s6State.askAnswer);
        const askBeforeFinish =
          !s6State.askError &&
          !s6State.finalExistedBeforeAsk &&
          !s6State.turnFinishedWhenAskReturned;
        const ok =
          finalOk &&
          askReferencedLiveState &&
          askBeforeFinish &&
          s6State.sawSidecarCompletedSse;
        return {
          ok,
          detail: ok
            ? `sidecar ask=${s6State.askDurationMs}ms before finish (referenced PHASE_ALPHA_4921, sse=sidecar.completed, heartbeats=${s6State.heartbeats}) + final.txt=${finalContent.length}B`
            : `askBeforeFinish=${askBeforeFinish} refState=${askReferencedLiveState} sse=${s6State.sawSidecarCompletedSse} finalOk=${finalOk} askErr=${s6State.askError ?? 'none'} ans=${JSON.stringify(s6State.askAnswer.slice(0, 120))}`,
        };
      },
    },
    s7: {
      id: 's7',
      name: 'Live Mid-Run Steer Redirection',
      prompt: [
        `Task: First call \`hi0_execute\` (Python) to create \`/workspace/out/${runTag}-s7/step1.txt\` containing \`"STEP1_RUNNING\\n"\` and call \`time.sleep(8)\` so live mid-run steering instructions can arrive.`,
        'After that tool call returns, carry out any steered instructions and provide a brief summary.',
      ].join('\n'),
      onManagedEvent(ev, ctx) {
        if (ev.type === 'steer.accepted') {
          s7State.sawSteerAcceptedSse = true;
        }
        if (ev.type === 'tool.started' && !s7State.steerSent) {
          s7State.steerSent = true;
          return (async () => {
            await new Promise((r) => setTimeout(r, 1_500));
            if (ctx.isFinished()) return;
            try {
              const steerRes = await ctx.api(
                `/api/managed/sessions/${encodeURIComponent(ctx.sessionId)}/prompt`,
                {
                  method: 'POST',
                  body: JSON.stringify({
                    mode: 'steer',
                    text: `LIVE STEER OVERRIDE: Before completing this turn, write the exact override token "${s7OverrideToken}" to /workspace/out/${runTag}-s7/override.txt and include "${s7OverrideToken}" in your final reply.`,
                  }),
                },
              );
              s7State.steerAcceptedApi = Boolean(steerRes.accepted);
            } catch (err) {
              s7State.steerError = err instanceof Error ? err.message : String(err);
            }
          })();
        }
        return undefined;
      },
      verify(_sd, replyText = '') {
        const overridePath = join(spaceDir, 'out', `${runTag}-s7`, 'override.txt');
        const fileText = existsSync(overridePath) ? readFileSync(overridePath, 'utf8') : '';
        const fileHasToken = fileText.includes(s7OverrideToken);
        const replyHasToken = String(replyText).includes(s7OverrideToken);
        const ok =
          !s7State.steerError &&
          s7State.steerAcceptedApi &&
          s7State.sawSteerAcceptedSse &&
          (fileHasToken || replyHasToken);
        return {
          ok,
          detail: ok
            ? `steer.accepted verified + token ${s7OverrideToken} (${fileHasToken ? 'override.txt' : 'reply'}${fileHasToken && replyHasToken ? ' + reply' : ''})`
            : `accepted=${s7State.steerAcceptedApi} sse=${s7State.sawSteerAcceptedSse} file=${fileHasToken} reply=${replyHasToken} err=${s7State.steerError ?? 'none'}`,
        };
      },
    },
    s8: {
      id: 's8',
      name: 'Needs-You Decision Pause & Resume (ask_user_questions)',
      prompt: [
        `Task: Before writing any output file, you MUST call \`ask_user_questions\` with 1 question (id: "theme_choice") offering 2 options: "Cloud Light" and "${s8ChoiceCode}".`,
        `Wait for the user's answer, then write the exact chosen option string into \`/workspace/out/${runTag}-s8/choice.txt\` and confirm in 1 sentence.`,
      ].join('\n'),
      onManagedEvent(ev, ctx) {
        if (ev.type === 'session.updated') {
          const st = ev.session?.status ?? ev.status;
          if (st === 'waiting_question') s8State.sawWaitingQuestion = true;
        }
        if (ev.type === 'question.answered') {
          s8State.sawQuestionAnswered = true;
        }
        if (ev.type === 'question.asked' && !s8State.answered) {
          s8State.answered = true;
          s8State.sawQuestionAsked = true;
          const req = ev.question || ev.request;
          const requestId = req?.requestId;
          const firstQ = Array.isArray(req?.questions) ? req.questions[0] : null;
          const qId = firstQ?.id || 'theme_choice';
          const matchedOpt = Array.isArray(firstQ?.options)
            ? firstQ.options.find(
                (o) =>
                  String(o?.label || '').includes(s8ChoiceCode) ||
                  String(o?.id || '').includes(s8ChoiceCode),
              )
            : null;
          const chosenVal = matchedOpt?.label || matchedOpt?.id || s8ChoiceCode;
          return (async () => {
            await new Promise((r) => setTimeout(r, 350));
            try {
              if (!requestId) {
                throw new Error('Missing requestId in question.asked event');
              }
              await ctx.api(
                `/api/managed/sessions/${encodeURIComponent(ctx.sessionId)}/answer`,
                {
                  method: 'POST',
                  body: JSON.stringify({
                    requestId,
                    action: 'answered',
                    answers: { [qId]: chosenVal },
                  }),
                },
              );
            } catch (err) {
              s8State.answerError = err instanceof Error ? err.message : String(err);
            }
          })();
        }
        return undefined;
      },
      verify(_sd, replyText = '') {
        const choicePath = join(spaceDir, 'out', `${runTag}-s8`, 'choice.txt');
        const choiceText = existsSync(choicePath) ? readFileSync(choicePath, 'utf8').trim() : '';
        const fileOk = choiceText.includes(s8ChoiceCode);
        const ok =
          !s8State.answerError &&
          s8State.sawQuestionAsked &&
          s8State.sawWaitingQuestion &&
          s8State.sawQuestionAnswered &&
          fileOk;
        return {
          ok,
          detail: ok
            ? `paused on waiting_question -> answered ${s8ChoiceCode} -> choice.txt=${choiceText.length}B`
            : `asked=${s8State.sawQuestionAsked} waiting=${s8State.sawWaitingQuestion} answered=${s8State.sawQuestionAnswered} fileOk=${fileOk} err=${s8State.answerError ?? 'none'}`,
        };
      },
    },
    s9: {
      id: 's9',
      name: 'Live Duplex Voice WebSocket (/api/managed/live) + Stage Tool Grounding',
      async customManagedRunner(opts) {
        const started = Date.now();
        let lastEventAt = started;
        let maxGapMs = 0;
        let toolCalls = 0;
        let toolErrors = 0;

        const created = await managedApi(opts.hubUrl, opts.sessionToken, '/api/managed/sessions', {
          method: 'POST',
          body: JSON.stringify({
            title: `[QA-s9] Live Stage ${s9StageToken}`,
            ...(opts.provider ? { provider: opts.provider } : {}),
            ...(opts.model ? { model: opts.model } : {}),
          }),
        });
        const sessionId = created.session.id;

        try {
          const pcm = synthesizeSpokenPcm16Le16k(
            'Please call get live stage status right now and tell me the current status of my desktop session in one short sentence.',
          );
          const wsBase = opts.hubUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
          const wsUrl = new URL(`${wsBase}/api/managed/live`);
          wsUrl.searchParams.set('sessionId', sessionId);
          if (opts.sessionToken) {
            wsUrl.searchParams.set('sessionToken', opts.sessionToken);
          }

          await new Promise((resolveDone) => {
            let settled = false;
            let settleTimer = null;
            let streamClosed = false;

            const ws = new WebSocket(wsUrl.toString(), {
              headers: {
                Origin: opts.hubUrl,
                ...(opts.sessionToken ? { 'X-Hi0-Session-Token': opts.sessionToken } : {}),
              },
            });

            const finish = (errMsg = null) => {
              if (settled) return;
              settled = true;
              streamClosed = true;
              if (errMsg && !s9State.liveError) s9State.liveError = errMsg;
              if (settleTimer) clearTimeout(settleTimer);
              clearTimeout(hardTimer);
              try {
                if (ws.readyState === 1 || ws.readyState === 0) ws.close(1000, 'qa-done');
              } catch {
                // Ignore close race
              }
              resolveDone();
            };

            const hardTimer = setTimeout(() => {
              finish(
                s9State.audioOutBytes > 0 && s9State.completedTools.length > 0
                  ? null
                  : 'Timed out waiting for live duplex voice + stage tool completion',
              );
            }, Math.min(45_000, opts.timeoutSec * 1000));

            const scheduleSettleCheck = () => {
              if (
                s9State.readyModel &&
                s9State.completedTools.length > 0 &&
                s9State.audioOutBytes >= 24_000 &&
                s9State.outputTranscript.trim().length >= 16
              ) {
                if (settleTimer) clearTimeout(settleTimer);
                settleTimer = setTimeout(() => finish(null), 1_100);
              }
            };

            ws.addEventListener('message', (ev) => {
              const now = Date.now();
              const gap = now - lastEventAt;
              if (gap > maxGapMs) maxGapMs = gap;
              lastEventAt = now;

              let msg;
              try {
                msg = JSON.parse(String(ev.data));
              } catch {
                return;
              }

              if (msg.type === 'live.ready') {
                s9State.readyModel = String(msg.model || '');
                s9State.readyMode = String(msg.mode || '');
                s9State.inputRateHz = Number(msg.inputSampleRateHz || 0);
                s9State.outputRateHz = Number(msg.outputSampleRateHz || 0);

                void (async () => {
                  for (let off = 0; off < pcm.length; off += 640) {
                    if (streamClosed || ws.readyState !== 1) return;
                    const chunk = pcm.subarray(off, Math.min(off + 640, pcm.length));
                    s9State.audioInBytes += chunk.length;
                    ws.send(
                      JSON.stringify({
                        type: 'audio.input',
                        data: chunk.toString('base64'),
                        sampleRateHz: 16000,
                      }),
                    );
                    await new Promise((r) => setTimeout(r, 14));
                  }
                  const silenceB64 = Buffer.alloc(640).toString('base64');
                  for (let i = 0; i < 65; i += 1) {
                    if (streamClosed || ws.readyState !== 1) return;
                    ws.send(
                      JSON.stringify({
                        type: 'audio.input',
                        data: silenceB64,
                        sampleRateHz: 16000,
                      }),
                    );
                    await new Promise((r) => setTimeout(r, 20));
                  }
                })();
                return;
              }

              if (msg.type === 'tool.call') {
                if (msg.status === 'started') {
                  toolCalls += 1;
                } else if (msg.status === 'completed') {
                  s9State.completedTools.push(String(msg.name || 'tool'));
                  const preview = String(msg.resultPreview || '');
                  if (preview.includes(sessionId) || preview.includes(s9StageToken)) {
                    s9State.sawTokenInSnapshot = true;
                  }
                  scheduleSettleCheck();
                } else if (msg.status === 'error') {
                  toolErrors += 1;
                }
                return;
              }

              if (msg.type === 'audio.output' && typeof msg.data === 'string') {
                s9State.audioOutBytes += Buffer.byteLength(msg.data, 'base64');
                scheduleSettleCheck();
                return;
              }

              if (msg.type === 'transcript.output') {
                if (typeof msg.text === 'string' && msg.text.trim()) {
                  s9State.outputTranscript = msg.text.trim();
                } else if (typeof msg.delta === 'string') {
                  s9State.outputTranscript += msg.delta;
                }
                if (
                  msg.final &&
                  s9State.completedTools.length > 0 &&
                  s9State.audioOutBytes >= 24_000
                ) {
                  finish(null);
                  return;
                }
                scheduleSettleCheck();
                return;
              }

              if (msg.type === 'live.error') {
                finish(`live.error(${msg.code || 'unknown'}): ${msg.error || 'error'}`);
              }
            });

            ws.addEventListener('error', () => {
              finish('WebSocket error connecting to /api/managed/live');
            });

            ws.addEventListener('close', (ev) => {
              if (!settled) {
                finish(
                  s9State.audioOutBytes > 0 && s9State.completedTools.length > 0
                    ? null
                    : `WS closed early (code=${ev.code || 0})`,
                );
              }
            });
          });
        } finally {
          if (!opts.keepTmp) {
            await managedApi(
              opts.hubUrl,
              opts.sessionToken,
              `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
              { method: 'DELETE' },
            ).catch(() => null);
          }
        }

        return {
          elapsedMs: Date.now() - started,
          maxGapSec: Number((maxGapMs / 1000).toFixed(1)),
          toolCalls: Math.max(toolCalls, s9State.completedTools.length),
          toolErrors,
          replyText: s9State.outputTranscript,
          error: s9State.liveError,
        };
      },
      verify() {
        const handshakeOk =
          Boolean(s9State.readyModel) &&
          s9State.inputRateHz === 16000 &&
          s9State.outputRateHz === 24000;
        const toolOk = s9State.completedTools.some(
          (name) => name === 'get_live_stage_status' || name === 'get_live_stage_snapshot',
        );
        const audioOk = s9State.audioOutBytes >= 24_000;
        const transcriptOk = s9State.outputTranscript.trim().length >= 12;
        const ok =
          !s9State.liveError &&
          handshakeOk &&
          toolOk &&
          s9State.sawTokenInSnapshot &&
          audioOk &&
          transcriptOk;
        return {
          ok,
          detail: ok
            ? `model=${s9State.readyModel} (${s9State.readyMode}), tool=${s9State.completedTools[0]} (${s9StageToken}), pcmOut=${s9State.audioOutBytes}B, caption=${s9State.outputTranscript.length}ch`
            : `err=${s9State.liveError ?? 'none'} model=${s9State.readyModel} tools=[${s9State.completedTools.join(',')}] tokenSnap=${s9State.sawTokenInSnapshot} pcmOut=${s9State.audioOutBytes}B caption=${JSON.stringify(s9State.outputTranscript.slice(0, 80))}`,
        };
      },
    },
    s10: {
      id: 's10',
      name: 'Intelligent UI Streaming Card + Grown Desktop Widget (hi0.desktop) + Pure Reset',
      prompt: [
        `Task: Complete BOTH steps below cleanly:`,
        `1. Inside \`hi0_execute\` (Python), call \`hi0.desktop.pin_ui("qa-s10-monitor", ui_doc, slot="top-right", title="QA Stage Monitor", badge="${s10WidgetToken}")\` to grow a live \`"intelligent-ui"\` desktop widget on the wallpaper stage, where \`ui_doc\` is a valid \`Hi0UiDocument\` dict (\`{"version": 1, "title": "QA Stage Monitor", "badge": "${s10WidgetToken}", "root": {"type": "stack", "children": [...]}}\`) containing at least a \`{"type": "metric", "label": "CPU", "value": "18%"}\`, a \`{"type": "sparkline", "label": "Throughput", "values": [32, 48, 44, 61, 78]}\`, and a \`{"type": "slider", "stateKey": "threshold", "label": "Alert Threshold", "min": 0, "max": 100, "defaultValue": 75}\`. Call \`hi0.desktop.list()\` to verify it is pinned, and LEAVE it pinned (do NOT clear widgets yourself so QA can inspect the grown desktop stage!).`,
        `2. In your final assistant Markdown reply, include a fenced \`\`\`hi0-ui JSON block (\`version: 1\`, \`title: "Release Readiness"\`, \`badge: "${s10CardToken}"\`) whose \`root\` (\`"type": "stack"\`) contains a \`"metric"\`, a \`"bar-chart"\` (or \`"sparkline"\`), an interactive \`"slider"\`, and an interactive \`"checklist"\` (at least 2 items).`,
      ].join('\n'),
      async verify(_sd, replyText = '', opts) {
        let desktopSnap = null;
        let resetCleanOk = false;
        let verifyErr = null;
        try {
          desktopSnap = await managedApi(
            opts.hubUrl,
            opts.sessionToken,
            '/api/managed/desktop',
          );
        } catch (err) {
          verifyErr = err instanceof Error ? err.message : String(err);
        } finally {
          if (!opts?.keepTmp && opts?.hubUrl) {
            await managedApi(opts.hubUrl, opts.sessionToken, '/api/managed/desktop', {
              method: 'PUT',
              body: JSON.stringify({ clearWidgets: true }),
            }).catch(() => null);
            const afterClear = await managedApi(
              opts.hubUrl,
              opts.sessionToken,
              '/api/managed/desktop',
            ).catch(() => null);
            const afterList =
              afterClear?.state?.widgets ??
              afterClear?.customization?.widgets ??
              afterClear?.widgets ??
              null;
            resetCleanOk = Array.isArray(afterList) && afterList.length === 0;
          } else {
            resetCleanOk = true;
          }
        }

        const widgets =
          desktopSnap?.state?.widgets ??
          desktopSnap?.customization?.widgets ??
          desktopSnap?.widgets ??
          [];
        const grownWidget = Array.isArray(widgets)
          ? widgets.find(
              (w) =>
                w &&
                w.kind === 'intelligent-ui' &&
                (w.id === 'qa-s10-monitor' ||
                  JSON.stringify(w).includes(s10WidgetToken)),
            )
          : null;
        const grownHasToken = grownWidget
          ? JSON.stringify(grownWidget).includes(s10WidgetToken)
          : false;

        const blocks = extractHi0UiBlocks(replyText);
        let parsedInlineDoc = null;
        for (const rawBlock of blocks) {
          try {
            const cand = JSON.parse(rawBlock);
            if (cand && typeof cand === 'object' && cand.root) {
              parsedInlineDoc = cand;
              break;
            }
          } catch {
            // Try next block
          }
        }
        const inlineRaw = parsedInlineDoc ? JSON.stringify(parsedInlineDoc) : '';
        const inlineHasToken = inlineRaw.includes(s10CardToken);
        const inlineHasControls =
          inlineRaw.includes('"metric"') &&
          (inlineRaw.includes('"bar-chart"') || inlineRaw.includes('"sparkline"')) &&
          inlineRaw.includes('"slider"') &&
          inlineRaw.includes('"checklist"');

        const ok =
          !verifyErr &&
          Boolean(grownWidget) &&
          grownHasToken &&
          Boolean(parsedInlineDoc) &&
          inlineHasToken &&
          inlineHasControls &&
          resetCleanOk;

        return {
          ok,
          detail: ok
            ? `grown=${grownWidget.id}@${grownWidget.slot || 'slot'} (${s10WidgetToken}) + inline hi0-ui (${s10CardToken}) + pureReset=0 widgets`
            : `grown=${Boolean(grownWidget)} grownTok=${grownHasToken} inline=${Boolean(parsedInlineDoc)} inlineTok=${inlineHasToken} controls=${inlineHasControls} reset=${resetCleanOk} err=${verifyErr ?? 'none'}`,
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

async function managedApi(hubUrl, sessionToken, path, init = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Origin: hubUrl,
    ...(sessionToken ? { 'X-Hi0-Session-Token': sessionToken } : {}),
    ...(init.headers || {}),
  };
  const res = await fetch(`${hubUrl}${path}`, { ...init, headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function runManagedScenario(opts, sc) {
  if (typeof sc.customManagedRunner === 'function') {
    return sc.customManagedRunner(opts);
  }
  const created = await managedApi(opts.hubUrl, opts.sessionToken, '/api/managed/sessions', {
    method: 'POST',
    body: JSON.stringify({
      title: `[QA-${sc.id}] ${sc.name}`,
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.model ? { model: opts.model } : {}),
    }),
  });
  const sessionId = created.session.id;
  const started = Date.now();
  let lastEventAt = started;
  let maxGapMs = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let replyText = '';
  let turnError = null;
  let sawRunning = false;
  let finished = false;

  const abortCtrl = new AbortController();
  const timer = setTimeout(() => abortCtrl.abort(), opts.timeoutSec * 1000);
  const pendingHookTasks = [];
  const hookErrors = [];
  const hookCtx = {
    sessionId,
    isFinished: () => finished,
    api: (path, init) => managedApi(opts.hubUrl, opts.sessionToken, path, init),
  };

  const ssePromise = (async () => {
    const res = await fetch(
      `${opts.hubUrl}/api/managed/events?sessionId=${encodeURIComponent(sessionId)}&afterSeq=0`,
      {
        headers: {
          Origin: opts.hubUrl,
          ...(opts.sessionToken ? { 'X-Hi0-Session-Token': opts.sessionToken } : {}),
        },
        signal: abortCtrl.signal,
      },
    );
    if (!res.ok || !res.body) {
      throw new Error(`SSE HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const ev = JSON.parse(line.slice(6));
          const now = Date.now();
          const gap = now - lastEventAt;
          if (gap > maxGapMs) maxGapMs = gap;
          lastEventAt = now;

          if (typeof sc.onManagedEvent === 'function') {
            const maybePromise = sc.onManagedEvent(ev, hookCtx);
            if (maybePromise && typeof maybePromise.then === 'function') {
              pendingHookTasks.push(
                maybePromise.catch((hookErr) => {
                  hookErrors.push(hookErr instanceof Error ? hookErr.message : String(hookErr));
                }),
              );
            }
          }

          if (ev.type === 'text.delta' && typeof ev.delta === 'string') {
            replyText += ev.delta;
          } else if (ev.type === 'tool.started') {
            toolCalls += 1;
          } else if (ev.type === 'tool.completed') {
            const tool = ev.tool || ev;
            if (tool.isError) toolErrors += 1;
          } else if (ev.type === 'turn.completed') {
            const finalTxt = ev.message?.text ?? ev.text;
            if (typeof finalTxt === 'string' && finalTxt.length > 0) {
              replyText = finalTxt;
            }
            finished = true;
            abortCtrl.abort();
            return;
          } else if (ev.type === 'turn.failed') {
            turnError = ev.error || 'turn.failed';
            finished = true;
            abortCtrl.abort();
            return;
          } else if (ev.type === 'session.updated') {
            const st = ev.session?.status ?? ev.status;
            if (st === 'running') sawRunning = true;
            if (sawRunning && (st === 'idle' || st === 'error' || st === 'cancelled')) {
              finished = true;
              abortCtrl.abort();
              return;
            }
          }
        }
      }
    }
  })().catch((err) => {
    if (!finished && err?.name !== 'AbortError') {
      turnError = err instanceof Error ? err.message : String(err);
    }
  });

  try {
    await managedApi(
      opts.hubUrl,
      opts.sessionToken,
      `/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ text: sc.prompt }),
      },
    );
    await ssePromise;
    if (pendingHookTasks.length > 0) {
      await Promise.allSettled(pendingHookTasks);
    }
    if (!turnError && hookErrors.length > 0) {
      turnError = hookErrors.join('; ');
    }
    if (!finished && !turnError) {
      turnError = `Timed out after ${opts.timeoutSec}s`;
    }
  } finally {
    clearTimeout(timer);
    if (!opts.keepTmp) {
      await managedApi(
        opts.hubUrl,
        opts.sessionToken,
        `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      ).catch(() => null);
    }
  }

  return {
    elapsedMs: Date.now() - started,
    maxGapSec: Number((maxGapMs / 1000).toFixed(1)),
    toolCalls,
    toolErrors,
    replyText,
    error: turnError,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = resolveHi0DataDir();
  let { token, userId, spaceDir } = resolveAuthAndSpace(dataDir, opts);

  if (opts.mode === 'managed') {
    const statusRes = await managedApi(opts.hubUrl, opts.sessionToken, '/api/managed/status');
    if (!process.env.HI0_WORKSPACE_DIR?.trim()) {
      const spRes = await managedApi(opts.hubUrl, opts.sessionToken, '/api/space').catch(() => null);
      if (typeof spRes?.spaceDir === 'string' && spRes.spaceDir.trim()) {
        spaceDir = spRes.spaceDir.trim();
      }
    }
    if (!spaceDir && !opts.dryRun) {
      throw new Error(
        `Could not resolve Hi0 Space directory from /api/space or HI0_WORKSPACE_DIR.`,
      );
    }
    console.log(`\nHi0 Computer · Layer 2 Black-Box QA (v0.4 Managed Agent Mode)`);
    console.log(`  Hub:       ${opts.hubUrl}`);
    console.log(
      `  Provider:  ${statusRes.config?.provider ?? statusRes.activeProvider ?? statusRes.provider ?? 'configured'} / ${statusRes.config?.model ?? statusRes.activeModel ?? statusRes.model ?? 'default'}`,
    );
    if (spaceDir) console.log(`  Space dir: ${spaceDir}\n`);

    if (opts.dryRun) {
      console.log('Dry-run passed: Managed Agent API reachable and authenticated.');
      return;
    }

    const runTag = `qa-${Date.now().toString(36)}`;
    const catalog = buildScenarios(runTag, 'managed', spaceDir);
    const selected = opts.scenarios.map((id) => {
      if (!catalog[id]) {
        throw new Error(`Unknown scenario "${id}". Valid: ${Object.keys(catalog).join(', ')}`);
      }
      return catalog[id];
    });

    const records = [];
    try {
      for (const sc of selected) {
        sc.setup?.();
        console.log(`Running [${sc.id}] ${sc.name}...`);
        const out = await runManagedScenario(opts, sc);
        const verify = await sc.verify(spaceDir, out.replyText, opts);
        const ok = !out.error && verify.ok;
        const record = {
          id: sc.id,
          name: sc.name,
          ok,
          elapsedSec: Number((out.elapsedMs / 1000).toFixed(1)),
          maxGapSec: out.maxGapSec,
          toolCalls: out.toolCalls,
          toolErrors: out.toolErrors,
          verifyDetail: verify.detail,
          error: ok ? null : out.error || verify.detail,
        };
        records.push(record);
        console.log(
          `  ${ok ? 'PASS' : 'FAIL'}  [${sc.id}] ${record.elapsedSec}s (maxGap=${record.maxGapSec}s, tools=${record.toolCalls}, errs=${record.toolErrors}) · ${verify.detail}`,
        );
        if (!ok && record.error) {
          console.error(`        detail: ${record.error}`);
        }
      }
    } finally {
      if (!opts.keepTmp && spaceDir) {
        for (const sc of selected) {
          rmSync(join(spaceDir, 'out', `${runTag}-${sc.id}`), { recursive: true, force: true });
        }
      }
      if (!opts.keepTmp) {
        await managedApi(opts.hubUrl, opts.sessionToken, '/api/managed/desktop', {
          method: 'PUT',
          body: JSON.stringify({ clearWidgets: true }),
        }).catch(() => null);
        const tabsRes = await managedApi(opts.hubUrl, opts.sessionToken, '/api/browser/tabs').catch(
          () => null,
        );
        const qaTabs = Array.isArray(tabsRes?.tabs)
          ? tabsRes.tabs.filter(
              (t) => typeof t?.url === 'string' && t.url.includes(`/out/${runTag}-`),
            )
          : [];
        for (const tab of qaTabs) {
          await managedApi(opts.hubUrl, opts.sessionToken, '/api/browser/tabs/close', {
            method: 'POST',
            body: JSON.stringify({ id: tab.id }),
          }).catch(() => null);
        }
      }
    }

    const passed = records.filter((r) => r.ok).length;
    const reportLines = [
      `# Hi0 Computer Managed Agent Black-Box QA Report (${runTag})`,
      '',
      `- Date: ${new Date().toISOString()}`,
      `- Hub: ${opts.hubUrl}`,
      `- Pass: ${passed}/${records.length}`,
      '',
      '| ID | Scenario | Result | Elapsed | Max Gap | Tools (Errs) | Verification |',
      '|---|---|---|---:|---:|---:|---|',
      ...records.map(
        (r) =>
          `| ${r.id} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.elapsedSec}s | ${r.maxGapSec}s | ${r.toolCalls} (${r.toolErrors}) | ${r.verifyDetail} |`,
      ),
      '',
    ];
    const reportPath = join(tmpdir(), `hi0-${runTag}-managed-report.md`);
    writeFileSync(reportPath, reportLines.join('\n'), 'utf8');
    console.log(`\nSummary: ${passed}/${records.length} passed`);
    console.log(`Report:  ${reportPath}`);
    if (passed !== records.length) {
      process.exitCode = 1;
    }
    return;
  }

  // External MCP mode via `fx`
  const fxBin = resolveFxBinary();
  const stdioEntry = join(ROOT, 'packages', 'mcp-server', 'dist', 'stdio.js');
  if (!existsSync(stdioEntry)) {
    throw new Error(`Missing ${stdioEntry}. Run \`pnpm build\` first.`);
  }

  const healthRes = await fetch(`${opts.hubUrl}/api/health`).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    throw new Error(`Hi0 Hub is not reachable at ${opts.hubUrl}. Launch Hi0 Computer first.`);
  }
  if (!spaceDir && !opts.dryRun) {
    throw new Error(
      `Could not resolve Hi0 Space directory from ${dataDir}/space.json or HI0_WORKSPACE_DIR.`,
    );
  }

  const runTag = `fx-qa-${Date.now().toString(36)}`;
  const qaDir = mkdtempSync(join(tmpdir(), `hi0-${runTag}-`));
  chmodSync(qaDir, 0o700);
  const mcpConfigPath = join(qaDir, '.mcp.json');

  console.log(`\nHi0 Computer · Layer 2 Black-Box QA via fx (MCP Mode)`);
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
        throw new Error(
          `Expected MCP tool "${reqTool}" in fx mcp show, got: [${toolNames.join(', ')}]`,
        );
      }
    }
    console.log(`  MCP tools: ${toolNames.join(', ')} (verified)\n`);

    if (opts.dryRun) {
      console.log('Dry-run passed: fx connected cleanly to Hi0 MCP with all Code Mode tools.');
      return;
    }

    const catalog = buildScenarios(runTag, 'mcp', spaceDir);
    const selected = opts.scenarios.map((id) => {
      if (!catalog[id]) {
        throw new Error(`Unknown scenario "${id}". Valid: ${Object.keys(catalog).join(', ')}`);
      }
      return catalog[id];
    });

    const records = [];
    for (const sc of selected) {
      sc.setup?.();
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

      const replyText =
        typeof parsed?.text === 'string'
          ? parsed.text
          : typeof parsed?.result === 'string'
            ? parsed.result
            : proc.stdout || '';
      const verify = sc.verify(spaceDir, replyText);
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
        error: ok
          ? null
          : (proc.stderr || parsed?.error || verify.detail || `exit=${proc.status}`)
              .trim()
              .slice(0, 400),
      };
      records.push(record);
      console.log(
        `  ${ok ? 'PASS' : 'FAIL'}  [${sc.id}] ${record.elapsedSec}s · ${verify.detail}` +
          (record.inputTokens != null
            ? ` · tokens=${record.inputTokens}in/${record.outputTokens}out`
            : ''),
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
      if (spaceDir) {
        for (const id of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']) {
          rmSync(join(spaceDir, 'out', `${runTag}-${id}`), { recursive: true, force: true });
        }
      }
    }
  }
}

main().catch((err) => {
  console.error(`\n[verify:fx] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

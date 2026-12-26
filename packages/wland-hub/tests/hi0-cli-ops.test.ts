import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { formatHelpText, parseCliArgs, runCli } from '../src/hi0-cli.js';
import {
  createSseFrameParser,
  HUB_SESSION_TOKEN_FILENAME,
  resolveHubSessionToken,
  resolveHubSessionTokenPath,
  type ParsedSseFrame,
} from '../src/hi0-cli-ops.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-cli-ops-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('hi0 CLI operational subcommands — unit tests', () => {
  it('formatHelpText lists operational subcommands alongside existing maintenance commands', () => {
    const help = formatHelpText();
    for (const cmd of [
      'hi0 run ',
      'hi0 sessions list',
      'hi0 sessions get',
      'hi0 sessions cancel',
      'hi0 logs ',
      'hi0 queue list',
      'hi0 queue add',
      'hi0 schedule list',
      'hi0 schedule add',
      'hi0 upload ',
      'hi0 doctor ',
      'hi0 init ',
      'hi0 status ',
      'hi0 skills list',
      'hi0 update keygen',
      'hi0 uninstall ',
    ]) {
      assert.ok(help.includes(cmd), `Expected help text to include "${cmd}"`);
    }
  });

  it('parseCliArgs parses all operational subcommands and flags cleanly', () => {
    const runArgs = parseCliArgs([
      'run',
      'Summarize quarterly metrics',
      '--wait',
      '--json',
      '--token',
      'tok_flag',
      '--title=Q4 Summary',
      '--provider',
      'openai',
      '--model=gpt-5',
      '--mode',
      'prompt',
      '--priority=HIGH',
      '--max-steps',
      '12',
      '--max-spend=2.5',
      '--timeout',
      '30000',
    ]);
    assert.equal(runArgs.command, 'run');
    assert.deepEqual(runArgs.positionals, ['Summarize quarterly metrics']);
    assert.equal(runArgs.wait, true);
    assert.equal(runArgs.json, true);
    assert.equal(runArgs.token, 'tok_flag');
    assert.equal(runArgs.title, 'Q4 Summary');
    assert.equal(runArgs.provider, 'openai');
    assert.equal(runArgs.model, 'gpt-5');
    assert.equal(runArgs.mode, 'prompt');
    assert.equal(runArgs.priority, 'HIGH');
    assert.equal(runArgs.maxSteps, 12);
    assert.equal(runArgs.maxSpendUsd, 2.5);
    assert.equal(runArgs.timeoutMs, 30000);

    const logsArgs = parseCliArgs(['logs', 'wrun_abc123', '-f', '--after-seq=42', '--json']);
    assert.equal(logsArgs.command, 'logs');
    assert.deepEqual(logsArgs.positionals, ['wrun_abc123']);
    assert.equal(logsArgs.follow, true);
    assert.equal(logsArgs.afterSeq, 42);
    assert.equal(logsArgs.json, true);

    const schedArgs = parseCliArgs([
      'schedule',
      'add',
      'Morning report',
      '--cron',
      '0 9 * * 1-5',
      '--tz=UTC',
      '--misfire',
      'skip',
      '--paused',
    ]);
    assert.equal(schedArgs.command, 'schedule');
    assert.deepEqual(schedArgs.positionals, ['add', 'Morning report']);
    assert.equal(schedArgs.cron, '0 9 * * 1-5');
    assert.equal(schedArgs.timezone, 'UTC');
    assert.equal(schedArgs.misfirePolicy, 'skip');
    assert.equal(schedArgs.paused, true);

    const uploadArgs = parseCliArgs(['upload', './report.csv', '--name', 'q4-report.csv', '--json']);
    assert.equal(uploadArgs.command, 'upload');
    assert.deepEqual(uploadArgs.positionals, ['./report.csv']);
    assert.equal(uploadArgs.name, 'q4-report.csv');
    assert.equal(uploadArgs.json, true);
  });

  it('resolveHubSessionToken respects precedence: --token > HI0_HUB_SESSION_TOKEN > 0600 runtime token file', () => {
    const dataDir = makeTempDir('token-prec');
    const tokenPath = resolveHubSessionTokenPath({ baseDataDir: dataDir });
    assert.equal(tokenPath, join(dataDir, HUB_SESSION_TOKEN_FILENAME));
    writeFileSync(tokenPath, 'file-session-token-1234567890abcdef\n', { mode: 0o600 });

    // 1. Flag wins over env and file
    const fromFlag = resolveHubSessionToken({
      tokenFlag: 'flag-token',
      env: { HI0_HUB_SESSION_TOKEN: 'env-token' },
      baseDataDir: dataDir,
    });
    assert.deepEqual(fromFlag, { token: 'flag-token', source: 'flag' });

    // 2. Env wins over file
    const fromEnv = resolveHubSessionToken({
      env: { HI0_HUB_SESSION_TOKEN: 'env-token' },
      baseDataDir: dataDir,
    });
    assert.deepEqual(fromEnv, { token: 'env-token', source: 'env' });

    // 3. Runtime file used when flag and env are absent
    const fromFile = resolveHubSessionToken({
      env: {},
      baseDataDir: dataDir,
    });
    assert.deepEqual(fromFile, {
      token: 'file-session-token-1234567890abcdef',
      source: 'file',
      filePath: tokenPath,
    });

    // 4. Symlink token file is rejected
    const symlinkDir = makeTempDir('token-symlink');
    const secretFile = join(symlinkDir, 'secret.txt');
    writeFileSync(secretFile, 'should-not-be-read\n', 'utf8');
    symlinkSync(secretFile, join(symlinkDir, HUB_SESSION_TOKEN_FILENAME));
    const fromSymlink = resolveHubSessionToken({ env: {}, baseDataDir: symlinkDir });
    assert.equal(fromSymlink, null);
  });

  it('createSseFrameParser handles chunk splits, comments, CRLF, and multi-line data', () => {
    const frames: ParsedSseFrame[] = [];
    const parser = createSseFrameParser((frame) => frames.push(frame));

    parser.push(': connected   \n\n');
    parser.push('id: 1\nevent: text.delta\nda');
    parser.push('ta: {"seq":1,"type":"text.delta","delta":"hi"}\n\n');
    parser.push(': ping\r\n\r\nid: 2\r\ndata: line1\r\ndata: line2\r\n\r\n');
    parser.flush();

    assert.equal(frames.length, 2);
    assert.deepEqual(frames[0], {
      id: '1',
      event: 'text.delta',
      data: '{"seq":1,"type":"text.delta","delta":"hi"}',
    });
    assert.deepEqual(frames[1], {
      id: '2',
      data: 'line1\nline2',
    });
  });

  it('returns actionable error messages and non-zero exit codes on missing token, unreachable Hub, and missing upload file', async () => {
    const emptyDataDir = makeTempDir('no-token');

    // Missing token
    const noTok = await runCli(['sessions', 'list', '--json'], {
      baseDataDir: emptyDataDir,
      env: {},
    });
    assert.equal(noTok.exitCode, 1);
    const noTokJson = JSON.parse(noTok.stdout) as { ok: boolean; code: string; error: string };
    assert.equal(noTokJson.ok, false);
    assert.equal(noTokJson.code, 'AUTH_TOKEN_MISSING');

    // Unreachable Hub
    const unreachable = await runCli(
      ['sessions', 'list', '--token', 'valid-looking-token', '--url', 'http://127.0.0.1:1'],
      {
        baseDataDir: emptyDataDir,
        env: {},
        fetchFn: (async () => {
          const err = new Error('fetch failed') as Error & { cause?: { code?: string } };
          err.cause = { code: 'ECONNREFUSED' };
          throw err;
        }) as unknown as typeof fetch,
      },
    );
    assert.equal(unreachable.exitCode, 1);
    assert.match(unreachable.stderr, /Cannot reach Hi0 Hub/);

    // Missing upload file
    const missingFile = await runCli(
      ['upload', join(emptyDataDir, 'does-not-exist.csv'), '--token', 'tok', '--json'],
      { baseDataDir: emptyDataDir, env: {} },
    );
    assert.equal(missingFile.exitCode, 1);
    const missingJson = JSON.parse(missingFile.stdout) as { ok: boolean; code: string };
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.code, 'FILE_NOT_FOUND');
  });
});

describe('hi0 CLI operational subcommands — Hub integration tests', () => {
  it('writes 0600 runtime token file outside workspaceDir and cleans it up on close', async () => {
    const baseDataDir = makeTempDir('hub-token-data');
    const workspaceDir = makeTempDir('hub-token-ws');

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const tokenPath = join(baseDataDir, HUB_SESSION_TOKEN_FILENAME);
    assert.equal(existsSync(tokenPath), true);
    assert.equal(readFileSync(tokenPath, 'utf8').trim(), hub.sessionToken);
    if (process.platform !== 'win32') {
      const mode = statSync(tokenPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected 0600 permissions, got 0${mode.toString(8)}`);
    }

    await hub.close();
    assert.equal(existsSync(tokenPath), false, 'Expected runtime token file to be cleaned up on close');

    // Guardrail: never write token file when baseDataDir is inside workspaceDir
    const nestedBase = join(workspaceDir, 'nested-data');
    mkdirSync(nestedBase, { recursive: true });
    const hubInsideWs = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: nestedBase,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hubInsideWs.close());
    assert.equal(
      existsSync(join(nestedBase, HUB_SESSION_TOKEN_FILENAME)),
      false,
      'Must never write runtime token file inside workspaceDir',
    );
  });

  it('exercises run --wait --json, sessions, queue, schedule, upload, and auth errors against live Hub', async () => {
    const baseDataDir = makeTempDir('e2e-data');
    const workspaceDir = makeTempDir('e2e-ws');

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedSseHeartbeatMs: 250,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          if (ctx.text.includes('FAIL_NOW')) {
            throw new Error('Simulated agent failure');
          }
          ctx.emitTextDelta('Quarterly ');
          await new Promise((r) => setTimeout(r, 25));
          ctx.emitTextDelta('metrics ready.');
          return { stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());

    const commonDeps = {
      hubUrl: hub.url,
      baseDataDir,
      env: {},
    };

    // 1. Invalid token is rejected by Hub hasValidHubSession (401)
    const badAuth = await runCli(['sessions', 'list', '--token', 'wrong-token', '--json'], commonDeps);
    assert.equal(badAuth.exitCode, 1);
    const badAuthJson = JSON.parse(badAuth.stdout) as { ok: boolean; code: string };
    assert.equal(badAuthJson.ok, false);
    assert.equal(badAuthJson.code, 'AUTH_REQUIRED');

    // 2. hi0 run <prompt> --wait --json authenticates via 0600 runtime token file
    const runOk = await runCli(
      ['run', 'Summarize quarterly metrics', '--wait', '--title', 'Q4 Metrics', '--json'],
      commonDeps,
    );
    assert.equal(runOk.exitCode, 0, `Unexpected failure: ${runOk.stdout} ${runOk.stderr}`);
    const runJson = JSON.parse(runOk.stdout) as {
      ok: boolean;
      sessionId: string;
      status: string;
      text: string;
      eventsCount: number;
    };
    assert.equal(runJson.ok, true);
    assert.match(runJson.sessionId, /^wrun_/);
    assert.equal(runJson.text, 'Quarterly metrics ready.');
    assert.ok(runJson.eventsCount >= 2);

    // 3. hi0 run with failing turn exits with code 1 and ok: false
    const runFail = await runCli(['run', 'FAIL_NOW please', '--wait', '--json'], commonDeps);
    assert.equal(runFail.exitCode, 1);
    const runFailJson = JSON.parse(runFail.stdout) as { ok: boolean; error?: string };
    assert.equal(runFailJson.ok, false);
    assert.match(runFailJson.error ?? '', /Simulated agent failure/);

    // 4. hi0 sessions list / get / cancel
    const sessList = await runCli(['sessions', 'list', '--limit', '10', '--json'], commonDeps);
    assert.equal(sessList.exitCode, 0);
    const sessListJson = JSON.parse(sessList.stdout) as { ok: boolean; sessions: Array<{ id: string }> };
    assert.equal(sessListJson.ok, true);
    assert.ok(sessListJson.sessions.some((s) => s.id === runJson.sessionId));

    const sessGet = await runCli(['sessions', 'get', runJson.sessionId, '--json'], commonDeps);
    assert.equal(sessGet.exitCode, 0);
    const sessGetJson = JSON.parse(sessGet.stdout) as { ok: boolean; session: { id: string; title: string } };
    assert.equal(sessGetJson.ok, true);
    assert.equal(sessGetJson.session.id, runJson.sessionId);
    assert.equal(sessGetJson.session.title, 'Q4 Metrics');

    const sessCancel = await runCli(['sessions', 'cancel', runJson.sessionId, '--json'], commonDeps);
    assert.equal(sessCancel.exitCode, 0);
    const sessCancelJson = JSON.parse(sessCancel.stdout) as { ok: boolean; cancelled: boolean };
    assert.equal(sessCancelJson.ok, true);
    assert.equal(sessCancelJson.cancelled, true);

    // 5. hi0 logs <sessionId> --json replays NDJSON events cleanly
    const logsReplay = await runCli(['logs', runJson.sessionId, '--json'], {
      ...commonDeps,
      sseIdleTimeoutMs: 80,
    });
    assert.equal(logsReplay.exitCode, 0);
    const logLines = logsReplay.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; sessionId: string });
    assert.ok(logLines.length >= 2);
    assert.ok(logLines.every((ev) => ev.sessionId === runJson.sessionId));
    assert.ok(logLines.some((ev) => ev.type === 'turn.completed'));

    // 6. hi0 queue add / list / pause / resume / cancel
    const qAdd = await runCli(
      ['queue', 'add', 'Generate weekly summary', '--priority', 'HIGH', '--paused', '--json'],
      commonDeps,
    );
    assert.equal(qAdd.exitCode, 0);
    const qAddJson = JSON.parse(qAdd.stdout) as { ok: boolean; task: { id: string; status: string; priority: string } };
    assert.equal(qAddJson.ok, true);
    assert.equal(qAddJson.task.priority, 'HIGH');
    assert.equal(qAddJson.task.status, 'paused');
    const taskId = qAddJson.task.id;

    const qList = await runCli(['queue', 'list', '--json'], commonDeps);
    assert.equal(qList.exitCode, 0);
    const qListJson = JSON.parse(qList.stdout) as { ok: boolean; tasks: Array<{ id: string }> };
    assert.ok(qListJson.tasks.some((t) => t.id === taskId));

    const qResume = await runCli(['queue', 'resume', taskId, '--json'], commonDeps);
    assert.equal(qResume.exitCode, 0);
    assert.equal((JSON.parse(qResume.stdout) as { task: { status: string } }).task.status, 'queued');

    const qPause = await runCli(['queue', 'pause', taskId, '--json'], commonDeps);
    assert.equal(qPause.exitCode, 0);
    assert.equal((JSON.parse(qPause.stdout) as { task: { status: string } }).task.status, 'paused');

    const qCancel = await runCli(['queue', 'cancel', taskId, '--json'], commonDeps);
    assert.equal(qCancel.exitCode, 0);
    assert.equal((JSON.parse(qCancel.stdout) as { task: { status: string } }).task.status, 'cancelled');

    // 7. hi0 schedule add / list / pause / resume / cancel
    const sAdd = await runCli(
      ['schedule', 'add', 'Check metrics', '--cron', '0 9 * * 1-5', '--tz', 'UTC', '--json'],
      commonDeps,
    );
    assert.equal(sAdd.exitCode, 0, `Schedule add failed: ${sAdd.stdout} ${sAdd.stderr}`);
    const sAddJson = JSON.parse(sAdd.stdout) as {
      ok: boolean;
      schedule: { id: string; status: string; cronExpression: string };
    };
    assert.equal(sAddJson.ok, true);
    assert.equal(sAddJson.schedule.cronExpression, '0 9 * * 1-5');
    const schedId = sAddJson.schedule.id;

    const sList = await runCli(['schedule', 'list', '--json'], commonDeps);
    assert.equal(sList.exitCode, 0);
    const sListJson = JSON.parse(sList.stdout) as { ok: boolean; schedules: Array<{ id: string }> };
    assert.ok(sListJson.schedules.some((s) => s.id === schedId));

    const sPause = await runCli(['schedule', 'pause', schedId, '--json'], commonDeps);
    assert.equal(sPause.exitCode, 0);
    assert.equal((JSON.parse(sPause.stdout) as { schedule: { status: string } }).schedule.status, 'paused');

    const sResume = await runCli(['schedule', 'resume', schedId, '--json'], commonDeps);
    assert.equal(sResume.exitCode, 0);
    assert.equal((JSON.parse(sResume.stdout) as { schedule: { status: string } }).schedule.status, 'active');

    const sCancel = await runCli(['schedule', 'cancel', schedId, '--json'], commonDeps);
    assert.equal(sCancel.exitCode, 0);
    assert.equal((JSON.parse(sCancel.stdout) as { schedule: { status: string } }).schedule.status, 'cancelled');

    // 8. hi0 upload <localFile> --name report.csv --json streams file into workspace
    const uploadSrcDir = makeTempDir('upload-src');
    const localCsv = join(uploadSrcDir, 'source.csv');
    const csvPayload = 'quarter,revenue\nQ1,100\nQ2,145\n';
    writeFileSync(localCsv, csvPayload, 'utf8');

    const upRes = await runCli(['upload', localCsv, '--name', 'report.csv', '--json'], commonDeps);
    assert.equal(upRes.exitCode, 0, `Upload failed: ${upRes.stdout} ${upRes.stderr}`);
    const upJson = JSON.parse(upRes.stdout) as {
      ok: boolean;
      name: string;
      relPath: string;
      size: number;
      path: string;
    };
    assert.equal(upJson.ok, true);
    assert.equal(upJson.name, 'report.csv');
    assert.equal(upJson.size, Buffer.byteLength(csvPayload));
    assert.ok(upJson.path.startsWith('/workspace/'));
    assert.equal(readFileSync(join(workspaceDir, upJson.relPath), 'utf8'), csvPayload);
  });

  it('hi0 logs --follow reconnects cleanly using Last-Event-ID and afterSeq without duplicates', async () => {
    const seenRequests: Array<{ afterSeq: string | null; lastEventId: string | undefined }> = [];
    let connectionCount = 0;

    const mockSseServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/api/managed/events') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers['x-hi0-session-token'] !== 'test-sse-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized' }));
        return;
      }
      connectionCount += 1;
      seenRequests.push({
        afterSeq: url.searchParams.get('afterSeq'),
        lastEventId:
          typeof req.headers['last-event-id'] === 'string'
            ? req.headers['last-event-id']
            : undefined,
      });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(': connected\n\n');

      if (connectionCount === 1) {
        // Send event 1 and drop connection to trigger reconnect
        const ev1 = { seq: 1, sessionId: 'wrun_reconnect', timestamp: 1, type: 'text.delta', delta: 'part1' };
        res.write(`id: 1\ndata: ${JSON.stringify(ev1)}\n\n`);
        res.end();
        return;
      }

      // Second connection: send duplicate event 1 (must be deduped) + new event 2
      const ev1 = { seq: 1, sessionId: 'wrun_reconnect', timestamp: 1, type: 'text.delta', delta: 'part1' };
      const ev2 = { seq: 2, sessionId: 'wrun_reconnect', timestamp: 2, type: 'text.delta', delta: 'part2' };
      res.write(`id: 1\ndata: ${JSON.stringify(ev1)}\n\n`);
      res.write(`id: 2\ndata: ${JSON.stringify(ev2)}\n\n`);
    });

    await new Promise<void>((resolveListen) => mockSseServer.listen(0, '127.0.0.1', resolveListen));
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          mockSseServer.closeAllConnections?.();
          mockSseServer.close(() => resolveClose());
        }),
    );

    const addr = mockSseServer.address();
    assert.ok(addr && typeof addr === 'object');
    const sseUrl = `http://127.0.0.1:${addr.port}`;

    const ac = new AbortController();
    const receivedLines: string[] = [];

    const res = await runCli(
      ['logs', 'wrun_reconnect', '--follow', '--json', '--token', 'test-sse-token', '--url', sseUrl],
      {
        signal: ac.signal,
        sseReconnectDelayMs: 25,
        stdoutWrite: (chunk) => {
          receivedLines.push(chunk);
          if (receivedLines.length >= 2) {
            ac.abort();
          }
        },
      },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0]?.afterSeq, '0');
    assert.equal(seenRequests[1]?.afterSeq, '1');
    assert.equal(seenRequests[1]?.lastEventId, '1');

    const parsed = receivedLines.map((l) => JSON.parse(l.trim()) as { seq: number; delta: string });
    assert.deepEqual(
      parsed.map((p) => [p.seq, p.delta]),
      [
        [1, 'part1'],
        [2, 'part2'],
      ],
    );
  });
});

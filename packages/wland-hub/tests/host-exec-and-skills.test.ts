import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import {
  listExternalAgentSkillDirs,
  resolveExternalAgentSkillInstallTargets,
} from '../src/external-agent-skills.js';
import { makeDefaultCliExecFn, resolveSkillInstallTargets } from '../src/hi0-cli.js';
import { makeDefaultExecFn } from '../src/uninstaller.js';

test('makeDefaultExecFn preserves process.env PATH and Path when caller passes a partial env', async () => {
  const prevPATH = process.env.PATH;
  const prevPath = process.env.Path;
  process.env.PATH = '/usr/local/bin:/usr/bin';
  process.env.Path = 'C:\\Windows\\System32';
  // On Windows, process.env is case-insensitive so PATH and Path alias the same variable.
  const isCaseInsensitiveEnv = process.env.PATH === 'C:\\Windows\\System32';
  try {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const execFn = makeDefaultExecFn('win32', { CUSTOM_FLAG: '1' }, async (_file, _args, options) => {
      seenEnv = options?.env;
      return { stdout: 'ok', stderr: '' };
    });

    const res = await execFn('docker', ['ps']);
    assert.equal(res.ok, true);
    assert.equal(seenEnv?.CUSTOM_FLAG, '1');
    assert.equal(seenEnv?.Path, 'C:\\Windows\\System32');
    assert.equal(
      seenEnv?.PATH,
      isCaseInsensitiveEnv ? 'C:\\Windows\\System32' : '/usr/local/bin:/usr/bin',
    );

    // Explicit Path in caller env is not overwritten by process.env.PATH
    let explicitEnv: NodeJS.ProcessEnv | undefined;
    const explicitExecFn = makeDefaultExecFn(
      'win32',
      { Path: 'D:\\Tools' },
      async (_file, _args, options) => {
        explicitEnv = options?.env;
        return { stdout: 'ok', stderr: '' };
      },
    );
    await explicitExecFn('docker', ['ps']);
    assert.equal(explicitEnv?.Path, 'D:\\Tools');
    assert.equal(explicitEnv?.PATH, undefined);
  } finally {
    if (isCaseInsensitiveEnv) {
      if (prevPath === undefined && prevPATH === undefined) delete process.env.Path;
      else process.env.Path = prevPath ?? prevPATH;
    } else {
      if (prevPATH === undefined) delete process.env.PATH;
      else process.env.PATH = prevPATH;
      if (prevPath === undefined) delete process.env.Path;
      else process.env.Path = prevPath;
    }
  }
});

test('makeDefaultExecFn forwards AbortSignal to both WSL and non-WSL commands and preserves 3-arg callers', async () => {
  const seenSignals: Array<AbortSignal | undefined> = [];
  const seenTimeouts: Array<number | undefined> = [];
  const execFn = makeDefaultExecFn('win32', { PATH: 'C:\\Windows' }, async (_file, _args, options) => {
    seenSignals.push(options?.signal);
    seenTimeouts.push(options?.timeout);
    return { stdout: Buffer.from('ok\n', 'utf8'), stderr: Buffer.alloc(0) };
  });

  // 3-arg caller without signal
  const threeArgRes = await execFn('docker', ['ps'], 7_500);
  assert.equal(threeArgRes.ok, true);
  assert.equal(seenSignals[0], undefined);
  assert.equal(seenTimeouts[0], 7_500);

  // 4-arg caller with signal on non-WSL command
  const nonWslAc = new AbortController();
  await execFn('docker', ['ps'], undefined, nonWslAc.signal);
  assert.equal(seenSignals[1], nonWslAc.signal);
  assert.equal(seenTimeouts[1], 15_000);

  // 4-arg caller with signal on WSL command
  const wslAc = new AbortController();
  await execFn('wsl.exe', ['-l', '-q'], 9_000, wslAc.signal);
  assert.equal(seenSignals[2], wslAc.signal);
  assert.equal(seenTimeouts[2], 9_000);
});

test('makeDefaultExecFn and makeDefaultCliExecFn preserve distinct default timeouts and ENOENT messages', async () => {
  const seenTimeouts: number[] = [];
  const enoentExecFile = async (
    _file: string,
    _args: readonly string[],
    options?: { timeout?: number },
  ) => {
    if (options?.timeout !== undefined) seenTimeouts.push(options.timeout);
    const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    throw err;
  };

  const uninstallExec = makeDefaultExecFn('linux', { PATH: '/usr/bin' }, enoentExecFile);
  const cliExec = makeDefaultCliExecFn('linux', { PATH: '/usr/bin' }, enoentExecFile);

  const uninstallRes = await uninstallExec('docker', ['ps']);
  const cliRes = await cliExec('docker', ['ps']);

  assert.equal(uninstallRes.ok, false);
  assert.equal(uninstallRes.error, 'docker not found');
  assert.equal(cliRes.ok, false);
  assert.equal(cliRes.error, 'docker not found in PATH');
  assert.deepEqual(seenTimeouts, [15_000, 5_000]);
});

test('external-agent-skills exposes canonical skill paths and resolves install targets consistently', () => {
  const home = '/tmp/hi0-fake-home';
  assert.deepEqual(listExternalAgentSkillDirs(home), [
    join(home, '.agents', 'skills', 'hi0-computer'),
    join(home, '.claude', 'skills', 'hi0-computer'),
    join(home, '.codex', 'skills', 'hi0-computer'),
  ]);

  const defaultTargets = resolveExternalAgentSkillInstallTargets(home, {
    pathExists: () => false,
  });
  assert.deepEqual(defaultTargets, [join(home, '.agents', 'skills', 'hi0-computer')]);

  const detectedTargets = resolveExternalAgentSkillInstallTargets(home, {
    pathExists: (p) => p === join(home, '.claude'),
  });
  assert.deepEqual(detectedTargets, [
    join(home, '.agents', 'skills', 'hi0-computer'),
    join(home, '.claude', 'skills', 'hi0-computer'),
  ]);

  const forcedTargets = resolveSkillInstallTargets(home, {
    includeClaude: true,
    includeCodex: true,
    pathExists: () => false,
  });
  assert.deepEqual(forcedTargets, listExternalAgentSkillDirs(home));
});

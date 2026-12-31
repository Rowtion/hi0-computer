import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const issPath = join(repoRoot, 'apps', 'win-installer', 'hi0-setup.iss');

function readIss(): string {
  return readFileSync(issPath, 'utf8');
}

test('TryRunAsInteractiveUser waits for process exit and requires WAIT_OBJECT_0 with ExitCode = 0 before returning Delegated', () => {
  const iss = readIss();
  const match = iss.match(
    /function\s+TryRunAsInteractiveUser\([^)]*\):\s*TInteractiveRunResult;([\s\S]*?)\r?\nend;/,
  );
  assert.ok(match, 'expected TryRunAsInteractiveUser function');
  const body = match[1];

  const createIdx = body.indexOf('CreateProcessWithTokenW(');
  const waitIdx = body.indexOf('WaitForSingleObject(ProcInfo.hProcess, UNINSTALL_CLI_TIMEOUT_MS)');
  const delegatedIdx = body.indexOf('Result := Delegated');
  assert.ok(createIdx >= 0 && waitIdx > createIdx, 'expected WaitForSingleObject after CreateProcessWithTokenW');
  assert.ok(
    delegatedIdx > waitIdx,
    'Result := Delegated must only be assigned after WaitForSingleObject completes',
  );

  // Timeout terminates child and returns DelegatedTimedOut
  assert.match(
    body,
    /if\s+WaitRes\s*=\s*WAIT_TIMEOUT\s+then[\s\S]*TerminateProcess\(ProcInfo\.hProcess,\s*1\)[\s\S]*Result\s*:=\s*DelegatedTimedOut;/,
  );
  // WAIT_OBJECT_0 checks GetExitCodeProcess and requires ExitCode = 0 for Delegated, else DelegatedFailed
  assert.match(
    body,
    /else\s+if\s+WaitRes\s*=\s*WAIT_OBJECT_0\s+then[\s\S]*if\s+GetExitCodeProcess\(ProcInfo\.hProcess,\s*ExitCode\)\s+then[\s\S]*if\s+ExitCode\s*=\s*0\s+then[\s\S]*Result\s*:=\s*Delegated[\s\S]*else[\s\S]*Result\s*:=\s*DelegatedFailed;/,
  );
  // GetExitCodeProcess failure and unexpected WaitRes also return DelegatedFailed
  assert.match(body, /GetExitCodeProcess failed under interactive user context[\s\S]*Result\s*:=\s*DelegatedFailed;/);
  assert.match(body, /WaitForSingleObject returned unexpected status under interactive user context[\s\S]*Result\s*:=\s*DelegatedFailed;/);
});

test('RunUnifiedUninstallCleanup warns interactively on delegation failure, timeout, launch failure, and non-zero exit across both paths', () => {
  const iss = readIss();
  const cleanupMatch = iss.match(/procedure\s+RunUnifiedUninstallCleanup;([\s\S]*?)\r?\nend;/);
  assert.ok(cleanupMatch, 'expected RunUnifiedUninstallCleanup procedure');
  const body = cleanupMatch[1];

  // Missing runtime files warn interactively and stay silent under UninstallSilent
  assert.match(
    body,
    /if\s+\(not\s+FileExists\(NodeExe\)\)\s+or\s+\(not\s+FileExists\(CliScript\)\)\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupFailed'\)/,
  );

  // Delegated path distinguishes DelegationFailed, DelegatedTimedOut, and DelegatedFailed
  assert.match(
    body,
    /if\s+RunResult\s*=\s*DelegationFailed\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallDelegationFailed'\)/,
  );
  assert.match(
    body,
    /if\s+RunResult\s*=\s*DelegatedTimedOut\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupTimedOut'\)/,
  );
  assert.match(
    body,
    /if\s+RunResult\s*=\s*DelegatedFailed\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupFailed'\)/,
  );

  // SameUser path distinguishes BoundedSucceeded, BoundedTimedOut, BoundedLaunchFailed, and non-zero exit
  assert.match(body, /if\s+BoundedResult\s*=\s*BoundedSucceeded\s+then[\s\S]*Exit;/);
  assert.match(
    body,
    /if\s+BoundedResult\s*=\s*BoundedTimedOut\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupTimedOut'\)/,
  );
  assert.match(
    body,
    /else\s+if\s+BoundedResult\s*=\s*BoundedLaunchFailed\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupFailed'\)/,
  );
  assert.match(
    body,
    /exited with non-zero code under current process token[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallCleanupFailed'\)/,
  );

  // Every SuppressibleMsgBox call in RunUnifiedUninstallCleanup must be guarded by `if not UninstallSilent then`
  const msgBoxCount = (body.match(/SuppressibleMsgBox\(/g) ?? []).length;
  const guardedMsgBoxCount = (body.match(/if\s+not\s+UninstallSilent\s+then\r?\n\s*SuppressibleMsgBox\(/g) ?? []).length;
  assert.ok(msgBoxCount >= 7, `expected at least 7 SuppressibleMsgBox calls, found ${msgBoxCount}`);
  assert.equal(guardedMsgBoxCount, msgBoxCount, 'every SuppressibleMsgBox must be guarded by UninstallSilent');
});

test('Bilingual fallback messages provide built-in Windows recovery commands and never reference hi0 uninstall --yes', () => {
  const iss = readIss();
  assert.doesNotMatch(iss, /hi0 uninstall --yes/i);

  for (const key of ['UninstallDelegationFailed', 'UninstallCleanupTimedOut', 'UninstallCleanupFailed']) {
    for (const lang of ['english', 'chinesesimplified']) {
      const re = new RegExp(`^${lang}\\.${key}=(.+)$`, 'm');
      const m = iss.match(re);
      assert.ok(m, `expected custom message ${lang}.${key}`);
      const msg = m[1];
      assert.ok(msg.includes('wsl --unregister hi0-computer'), `${lang}.${key} must include wsl --unregister hi0-computer`);
      assert.ok(msg.includes('%LOCALAPPDATA%\\Hi0'), `${lang}.${key} must include %LOCALAPPDATA%\\Hi0 removal`);
      assert.match(msg, /rmdir\s+\/s\s+\/q\s+"%LOCALAPPDATA%\\Hi0"/i, `${lang}.${key} must include rmdir command`);
    }
  }
});

test('Legacy per-user registry cleanup targets HKEY_USERS\\<SID> instead of elevated HKCU and skips cleanly if hive is unloaded', () => {
  const iss = readIss();

  // [Registry] must not delete legacy keys from elevated HKCU
  const registrySection = iss.match(/\[Registry\]([\s\S]*?)\r?\n\[/);
  assert.ok(registrySection, 'expected [Registry] section');
  assert.doesNotMatch(registrySection[1], /^\s*Root:\s*HKCU\b/m);
  assert.match(
    registrySection[1],
    /Root:\s*HKLM;\s*Subkey:\s*"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Hi0Computer";\s*Flags:\s*deletekey\s+dontcreatekey/,
  );

  // Win32 SID-to-string helpers are declared and properly free LocalAlloc memory
  assert.match(iss, /function\s+ConvertSidToStringSidW\([\s\S]*external\s+'ConvertSidToStringSidW@advapi32\.dll\s+stdcall';/);
  assert.match(iss, /function\s+lstrcpynW\([\s\S]*external\s+'lstrcpynW@kernel32\.dll\s+stdcall';/);
  assert.match(iss, /function\s+LocalFree\([\s\S]*external\s+'LocalFree@kernel32\.dll\s+stdcall';/);
  const convMatch = iss.match(/function\s+TryConvertSidToString\([^)]*\):\s*Boolean;([\s\S]*?)\r?\nend;/);
  assert.ok(convMatch, 'expected TryConvertSidToString helper');
  assert.match(convMatch[1], /finally[\s\S]*LocalFree\(RawSidPtr\)/);

  // RemoveInteractiveUserLegacyRegistryKeys resolves shell SID, guards unloaded hive, and deletes both keys
  const regCleanupMatch = iss.match(/procedure\s+RemoveInteractiveUserLegacyRegistryKeys;([\s\S]*?)\r?\nend;/);
  assert.ok(regCleanupMatch, 'expected RemoveInteractiveUserLegacyRegistryKeys procedure');
  const regBody = regCleanupMatch[1];
  assert.match(regBody, /ShellWnd\s*:=\s*GetShellWindow;[\s\S]*if\s+ShellWnd\s*=\s*0\s+then[\s\S]*Log\([\s\S]*Exit;/);
  assert.match(regBody, /TryConvertSidToString\(ShellUser\.SidPtr,\s*UserSid\)/);
  assert.match(regBody, /if\s+not\s+RegKeyExists\(HKEY_USERS,\s*UserSid\)\s+then[\s\S]*Log\([\s\S]*Exit;/);
  assert.match(regBody, /\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Hi0Computer/);
  assert.match(regBody, /\\Software\\Hi0Computer/);
  assert.match(regBody, /RegDeleteKeyIncludingSubkeys\(HKEY_USERS,\s*UninstallSubkey\)/);
  assert.match(regBody, /RegDeleteKeyIncludingSubkeys\(HKEY_USERS,\s*AppSubkey\)/);

  // Invoked during both install (upgrade) and uninstall
  const curStepMatch = iss.match(/procedure\s+CurStepChanged\(CurStep:\s*TSetupStep\);([\s\S]*?)\r?\nend;/);
  assert.ok(curStepMatch, 'expected CurStepChanged procedure');
  assert.match(curStepMatch[1], /RemoveInteractiveUserLegacyRegistryKeys;/);

  const curUninstallMatch = iss.match(
    /procedure\s+CurUninstallStepChanged\(CurUninstallStep:\s*TUninstallStep\);([\s\S]*?)\r?\nend;/,
  );
  assert.ok(curUninstallMatch, 'expected CurUninstallStepChanged procedure');
  assert.match(curUninstallMatch[1], /RemoveInteractiveUserLegacyRegistryKeys;/);
});

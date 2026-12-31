import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildWslInstallPowerShellScript,
  parseWslInstallScriptResult,
  WSL2_KERNEL_UPDATE_MSI_URL,
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  type WslInstallProxyConfig,
} from '../src/wsl-vm-driver.js';
import { resolveWslInstallProxyConfig } from '../src/wsl-install-proxy.js';

const BASE_SCRIPT_OPTIONS = {
  resultPath: 'C:\\Temp\\hi0-wsl-result.json',
  msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-update.msi',
  needsKernelUpdate: false,
} as const;

test('resolveWslInstallProxyConfig preserves bypassed mirror URL as null and resolves wsl.exe update proxy in custom mode', () => {
  const resolved = resolveWslInstallProxyConfig(
    {
      modernMsiUrls: [WSL2_MODERN_MSI_MIRROR_URL, WSL2_MODERN_MSI_GITHUB_URL],
      kernelMsiUrl: WSL2_KERNEL_UPDATE_MSI_URL,
      wslUpdateTargetUrl: WSL2_MODERN_MSI_GITHUB_URL,
    },
    {},
    {
      mode: 'custom',
      proxyUrl: 'http://corpuser@proxy.corp.local:8080/',
      bypass: 'dl.hi0.dev, localhost',
    },
  );

  assert.equal(resolved.mode, 'custom');
  assert.equal(resolved.proxyByUrl?.[WSL2_MODERN_MSI_MIRROR_URL], null);
  assert.equal(
    resolved.proxyByUrl?.[WSL2_MODERN_MSI_GITHUB_URL],
    'http://corpuser@proxy.corp.local:8080/',
  );
  assert.equal(
    resolved.proxyByUrl?.[WSL2_KERNEL_UPDATE_MSI_URL],
    'http://corpuser@proxy.corp.local:8080/',
  );
  assert.equal(resolved.wslUpdateProxyUrl, 'http://corpuser@proxy.corp.local:8080/');
  assert.equal(resolved.wslUpdateNoProxy, 'dl.hi0.dev, localhost');
});

test('resolveWslInstallProxyConfig marks wsl.exe update direct when github.com is bypassed in custom or system mode', () => {
  const customBypassed = resolveWslInstallProxyConfig(
    {
      modernMsiUrls: [WSL2_MODERN_MSI_MIRROR_URL, WSL2_MODERN_MSI_GITHUB_URL],
      kernelMsiUrl: WSL2_KERNEL_UPDATE_MSI_URL,
      wslUpdateTargetUrl: WSL2_MODERN_MSI_GITHUB_URL,
    },
    {},
    {
      mode: 'custom',
      proxyUrl: 'http://proxy.corp.local:8080/',
      bypass: 'github.com',
    },
  );
  assert.equal(customBypassed.proxyByUrl?.[WSL2_MODERN_MSI_GITHUB_URL], null);
  assert.equal(customBypassed.wslUpdateProxyUrl, null);
  assert.equal(customBypassed.wslUpdateNoProxy, undefined);

  const systemWithNoProxy = resolveWslInstallProxyConfig(
    {
      modernMsiUrls: [WSL2_MODERN_MSI_MIRROR_URL, WSL2_MODERN_MSI_GITHUB_URL],
      kernelMsiUrl: WSL2_KERNEL_UPDATE_MSI_URL,
      wslUpdateTargetUrl: WSL2_MODERN_MSI_GITHUB_URL,
    },
    {
      HTTPS_PROXY: 'http://sysproxy.corp.local:3128/',
      NO_PROXY: 'dl.hi0.dev',
    },
    { mode: 'system' },
  );
  assert.equal(systemWithNoProxy.mode, 'system');
  assert.equal(systemWithNoProxy.proxyByUrl?.[WSL2_MODERN_MSI_MIRROR_URL], null);
  assert.equal(
    systemWithNoProxy.proxyByUrl?.[WSL2_MODERN_MSI_GITHUB_URL],
    'http://sysproxy.corp.local:3128/',
  );
  assert.equal(systemWithNoProxy.wslUpdateProxyUrl, 'http://sysproxy.corp.local:3128/');
  assert.equal(systemWithNoProxy.wslUpdateNoProxy, 'dl.hi0.dev');

  const offResolved = resolveWslInstallProxyConfig(
    {
      modernMsiUrls: [WSL2_MODERN_MSI_MIRROR_URL, WSL2_MODERN_MSI_GITHUB_URL],
      kernelMsiUrl: WSL2_KERNEL_UPDATE_MSI_URL,
      wslUpdateTargetUrl: WSL2_MODERN_MSI_GITHUB_URL,
    },
    { HTTPS_PROXY: 'http://should-ignore:3128/' },
    { mode: 'off' },
  );
  assert.equal(offResolved.mode, 'off');
  assert.deepEqual(offResolved.proxyByUrl, {});
  assert.equal(offResolved.wslUpdateProxyUrl, null);
  assert.equal(offResolved.wslUpdateNoProxy, undefined);
});

test('buildWslInstallPowerShellScript distinguishes explicitly bypassed URLs from unmapped URLs and forces direct connection', () => {
  const proxyConfig: WslInstallProxyConfig = {
    mode: 'custom',
    defaultProxyUrl: 'http://fallback-proxy.corp.local:8080/',
    proxyByUrl: {
      [WSL2_MODERN_MSI_MIRROR_URL]: null,
      [WSL2_MODERN_MSI_GITHUB_URL]: 'http://127.0.0.1:7890/',
    },
    wslUpdateProxyUrl: 'http://127.0.0.1:7890/',
  };
  const script = buildWslInstallPowerShellScript({
    ...BASE_SCRIPT_OPTIONS,
    proxyConfig,
  });

  // Explicit null entry is serialized as $null; unmapped kernel URL is omitted from $proxyByUrl
  assert.ok(script.includes(`'${WSL2_MODERN_MSI_MIRROR_URL}' = $null`));
  assert.ok(script.includes(`'${WSL2_MODERN_MSI_GITHUB_URL}' = 'http://127.0.0.1:7890/'`));
  assert.ok(!script.includes(`'${WSL2_KERNEL_UPDATE_MSI_URL}' =`));
  assert.ok(script.includes("$defaultProxyUrl = 'http://fallback-proxy.corp.local:8080/'"));

  // Resolve-DownloadProxy returns direct = $true for $null entries and falls back to $defaultProxyUrl only for unmapped URLs
  assert.ok(script.includes('if ($proxyByUrl.ContainsKey($url)) {'));
  assert.ok(
    script.includes(
      'if ($null -eq $mappedProxy -or [string]::IsNullOrWhiteSpace([string]$mappedProxy)) {',
    ),
  );
  assert.ok(script.includes('return @{ direct = $true; proxy = "" }'));
  assert.ok(script.includes('return @{ direct = $false; proxy = $defaultProxyUrl }'));

  // Download-FileFast uses $isDirect (not only $proxyMode -eq "off") for both curl.exe and Invoke-WebRequest
  assert.ok(!script.includes('if ($proxyMode -eq "off") {\r\n      $curlArgs.Add("--noproxy")'));
  assert.ok(!script.includes('if ($proxyMode -eq "off") {\r\n      $prevWebProxy'));
  assert.ok(script.includes('if ($isDirect) {\r\n      $curlArgs.Add("--noproxy")\r\n      $curlArgs.Add("*")'));
  assert.ok(
    script.includes(
      'if ($isDirect) {\r\n      $prevWebProxy = [System.Net.WebRequest]::DefaultWebProxy\r\n      try {\r\n        [System.Net.WebRequest]::DefaultWebProxy = $null',
    ),
  );
});

test('buildWslInstallPowerShellScript handles passwordless proxy URLs without passing empty string to ConvertTo-SecureString', () => {
  const script = buildWslInstallPowerShellScript({
    ...BASE_SCRIPT_OPTIONS,
    proxyConfig: {
      mode: 'custom',
      proxyByUrl: {
        [WSL2_MODERN_MSI_MIRROR_URL]: 'http://user@proxy.corp.local:8080/',
        [WSL2_MODERN_MSI_GITHUB_URL]: 'http://user:@proxy.corp.local:8080/',
      },
      wslUpdateProxyUrl: 'http://user@proxy.corp.local:8080/',
    },
  });

  assert.ok(script.includes(`'${WSL2_MODERN_MSI_MIRROR_URL}' = 'http://user@proxy.corp.local:8080/'`));
  assert.ok(script.includes(`'${WSL2_MODERN_MSI_GITHUB_URL}' = 'http://user:@proxy.corp.local:8080/'`));
  assert.ok(
    script.includes(
      '$secPass = if ([string]::IsNullOrEmpty($proxyPass)) { New-Object System.Security.SecureString } else { ConvertTo-SecureString $proxyPass -AsPlainText -Force }',
    ),
  );
  assert.ok(
    script.includes(
      '$proxyCred = New-Object System.Management.Automation.PSCredential($proxyUser, $secPass)',
    ),
  );
});

test('buildWslInstallPowerShellScript scopes wsl.exe --update --web-download proxy env vars and restores them in finally', () => {
  const proxiedScript = buildWslInstallPowerShellScript({
    ...BASE_SCRIPT_OPTIONS,
    proxyConfig: {
      mode: 'custom',
      wslUpdateProxyUrl: 'http://alice:secretPass@proxy.corp.local:8080/',
      wslUpdateNoProxy: 'dl.hi0.dev, .corp.local',
    },
  });

  assert.ok(proxiedScript.includes('$wslUpdateDirect = $false'));
  assert.ok(
    proxiedScript.includes("$wslUpdateProxyUrl = 'http://alice:secretPass@proxy.corp.local:8080/'"),
  );
  assert.ok(proxiedScript.includes("$wslUpdateNoProxy = 'dl.hi0.dev, .corp.local'"));
  assert.ok(
    proxiedScript.includes(
      '[System.Environment]::SetEnvironmentVariable("HTTP_PROXY", $wslUpdateProxyUrl, "Process")',
    ),
  );
  assert.ok(
    proxiedScript.includes(
      '[System.Environment]::SetEnvironmentVariable("HTTPS_PROXY", $wslUpdateProxyUrl, "Process")',
    ),
  );
  assert.ok(
    proxiedScript.includes(
      '[System.Environment]::SetEnvironmentVariable("ALL_PROXY", $wslUpdateProxyUrl, "Process")',
    ),
  );
  assert.ok(
    proxiedScript.includes(
      '[System.Environment]::SetEnvironmentVariable("NO_PROXY", $noProxyVal, "Process")',
    ),
  );
  assert.ok(
    proxiedScript.includes(
      'finally {\r\n    foreach ($k in $proxyEnvNames) {\r\n      [System.Environment]::SetEnvironmentVariable($k, $savedProxyEnv[$k], "Process")',
    ),
  );
  // Invoke-Step label for wsl.exe never includes proxy credentials
  assert.ok(
    proxiedScript.includes(
      '$w2 = Invoke-WithWslUpdateProxy { Invoke-Step ($wslExe + " --update --web-download") $wslExe @("--update", "--web-download") }',
    ),
  );

  // Direct resolution clears all four proxy env vars
  const directScript = buildWslInstallPowerShellScript({
    ...BASE_SCRIPT_OPTIONS,
    proxyConfig: {
      mode: 'system',
      wslUpdateProxyUrl: null,
    },
  });
  assert.ok(directScript.includes('$wslUpdateDirect = $true'));
  assert.ok(directScript.includes("$wslUpdateProxyUrl = ''"));
  assert.ok(
    directScript.includes(
      'if ($wslUpdateDirect) {\r\n      foreach ($k in $proxyEnvNames) { [System.Environment]::SetEnvironmentVariable($k, $null, "Process") }',
    ),
  );

  // Result JSON parser redacts credentials from wsl.exe or curl error output
  const parsed = parseWslInstallScriptResult(
    JSON.stringify({
      ok: false,
      needsReboot: false,
      method: 'wsl-web-download',
      exitCode: 1,
      output:
        'proxy error http://alice:secretPass@proxy.corp.local:8080/ and http://user:@proxy.corp.local:8080/',
    }),
  );
  assert.ok(parsed?.output);
  assert.ok(!parsed.output.includes('secretPass'));
  assert.ok(!parsed.output.includes('user:@'));
  assert.equal(
    parsed.output,
    'proxy error http://***@proxy.corp.local:8080/ and http://***@proxy.corp.local:8080/',
  );

  if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-ps-wsl-proxy-ast-'));
    const psFile = join(dir, 'check-wsl-proxy.ps1');
    try {
      writeFileSync(psFile, `\uFEFF${proxiedScript}`, 'utf8');
      const errors = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}', [ref]$t, [ref]$e) | Out-Null; if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(errors.trim(), '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

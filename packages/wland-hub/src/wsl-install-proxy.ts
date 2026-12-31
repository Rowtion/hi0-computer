import {
  getRuntimeProxyConfig,
  resolveProxyUrlForTarget,
  type RuntimeProxyConfig,
  type RuntimeProxyMode,
} from './proxy-fetch.js';

export interface WslInstallProxyConfig {
  mode: RuntimeProxyMode;
  proxyByUrl?: Record<string, string | null>;
  defaultProxyUrl?: string | null;
  /** Resolved proxy URL for `wsl.exe --update --web-download` (`null` means explicit direct / no proxy). */
  wslUpdateProxyUrl?: string | null;
  /** Optional `NO_PROXY` / bypass list applied to `wsl.exe --update --web-download` when proxied. */
  wslUpdateNoProxy?: string;
}

/**
 * Resolves per-URL MSI download proxies and the fallback `wsl.exe --update --web-download`
 * proxy target from the non-elevated Hub process so UAC-elevated execution preserves user
 * proxy settings, bypass rules, and direct-mode exclusions.
 */
export function resolveWslInstallProxyConfig(
  urls: {
    modernMsiUrls: readonly string[];
    kernelMsiUrl: string;
    wslUpdateTargetUrl: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  runtimeProxy: RuntimeProxyConfig = getRuntimeProxyConfig(),
): WslInstallProxyConfig {
  if (runtimeProxy.mode === 'off') {
    return {
      mode: 'off',
      proxyByUrl: {},
      wslUpdateProxyUrl: null,
    };
  }

  const proxyByUrl: Record<string, string | null> = {};
  for (const targetUrl of [...urls.modernMsiUrls, urls.kernelMsiUrl]) {
    proxyByUrl[targetUrl] = resolveProxyUrlForTarget(targetUrl, env, runtimeProxy);
  }

  const wslUpdateProxyUrl = resolveProxyUrlForTarget(urls.wslUpdateTargetUrl, env, runtimeProxy);
  let wslUpdateNoProxy: string | undefined;
  if (wslUpdateProxyUrl) {
    const rawNoProxy =
      runtimeProxy.mode === 'custom'
        ? (runtimeProxy.bypass ?? '')
        : (env.NO_PROXY ?? env.no_proxy ?? '');
    const trimmed = rawNoProxy.trim();
    if (trimmed) {
      wslUpdateNoProxy = trimmed;
    }
  }

  return {
    mode: runtimeProxy.mode,
    proxyByUrl,
    wslUpdateProxyUrl,
    ...(wslUpdateNoProxy ? { wslUpdateNoProxy } : {}),
  };
}

/**
 * Emits Windows PowerShell 5.1-compatible proxy configuration variables for the elevated
 * WSL2 installer script. Preserves explicit `null` bypass entries in `$proxyByUrl` so
 * bypassed URLs are distinguished from unmapped URLs.
 */
export function buildWslInstallProxyPsVars(
  proxyConfig: WslInstallProxyConfig | undefined,
  escapePsSingleQuote: (value: string) => string,
): string[] {
  const proxyMode: RuntimeProxyMode =
    proxyConfig?.mode === 'custom' ||
    proxyConfig?.mode === 'off' ||
    proxyConfig?.mode === 'system'
      ? proxyConfig.mode
      : 'system';

  const defaultProxyPs =
    proxyMode === 'off'
      ? ''
      : escapePsSingleQuote((proxyConfig?.defaultProxyUrl ?? '').trim());

  const proxyMapEntries: string[] = [];
  if (proxyMode !== 'off' && proxyConfig?.proxyByUrl) {
    for (const [targetUrl, resolvedProxy] of Object.entries(proxyConfig.proxyByUrl)) {
      if (typeof resolvedProxy === 'string' && resolvedProxy.trim()) {
        proxyMapEntries.push(
          `'${escapePsSingleQuote(targetUrl)}' = '${escapePsSingleQuote(resolvedProxy.trim())}'`,
        );
      } else if (resolvedProxy === null || typeof resolvedProxy === 'string') {
        proxyMapEntries.push(`'${escapePsSingleQuote(targetUrl)}' = $null`);
      }
    }
  }
  const proxyMapPs = proxyMapEntries.length > 0 ? `@{ ${proxyMapEntries.join('; ')} }` : '@{}';

  let wslUpdateDirect = false;
  let wslUpdateProxyPs = '';
  let wslUpdateNoProxyPs = '';
  if (proxyMode === 'off') {
    wslUpdateDirect = true;
  } else if (proxyConfig?.wslUpdateProxyUrl !== undefined) {
    if (typeof proxyConfig.wslUpdateProxyUrl === 'string' && proxyConfig.wslUpdateProxyUrl.trim()) {
      wslUpdateProxyPs = escapePsSingleQuote(proxyConfig.wslUpdateProxyUrl.trim());
      wslUpdateNoProxyPs = escapePsSingleQuote((proxyConfig.wslUpdateNoProxy ?? '').trim());
    } else {
      wslUpdateDirect = true;
    }
  } else if (typeof proxyConfig?.defaultProxyUrl === 'string' && proxyConfig.defaultProxyUrl.trim()) {
    wslUpdateProxyPs = escapePsSingleQuote(proxyConfig.defaultProxyUrl.trim());
    wslUpdateNoProxyPs = escapePsSingleQuote((proxyConfig.wslUpdateNoProxy ?? '').trim());
  } else if (proxyConfig?.defaultProxyUrl === null) {
    wslUpdateDirect = true;
  }

  return [
    `$proxyMode = '${proxyMode}'`,
    `$defaultProxyUrl = '${defaultProxyPs}'`,
    `$proxyByUrl = ${proxyMapPs}`,
    `$wslUpdateDirect = ${wslUpdateDirect ? '$true' : '$false'}`,
    `$wslUpdateProxyUrl = '${wslUpdateProxyPs}'`,
    `$wslUpdateNoProxy = '${wslUpdateNoProxyPs}'`,
  ];
}

/**
 * Emits Windows PowerShell 5.1-compatible proxy resolution, fast download (`curl.exe` +
 * `Invoke-WebRequest` fallback with empty-password `SecureString` support), and scoped
 * `wsl.exe --update --web-download` environment handoff functions.
 */
export function buildWslInstallProxyPsFunctions(): string[] {
  return [
    'function Resolve-DownloadProxy([string]$url) {',
    '  if ($proxyMode -eq "off") { return @{ direct = $true; proxy = "" } }',
    '  if ($proxyByUrl.ContainsKey($url)) {',
    '    $mappedProxy = $proxyByUrl[$url]',
    '    if ($null -eq $mappedProxy -or [string]::IsNullOrWhiteSpace([string]$mappedProxy)) {',
    '      return @{ direct = $true; proxy = "" }',
    '    }',
    '    return @{ direct = $false; proxy = [string]$mappedProxy }',
    '  }',
    '  return @{ direct = $false; proxy = $defaultProxyUrl }',
    '}',
    '',
    'function Download-FileFast([string]$url, [string]$dest) {',
    '  $proxyPlan = Resolve-DownloadProxy $url',
    '  $isDirect = [bool]$proxyPlan.direct',
    '  $resolvedProxy = [string]$proxyPlan.proxy',
    '  $curlBin = Join-Path $system32 "curl.exe"',
    '  if (Test-Path -LiteralPath $curlBin) {',
    '    $curlArgs = New-Object System.Collections.Generic.List[string]',
    '    $curlArgs.AddRange([string[]]@("-fsSL", "-C", "-", "--retry", "3", "--connect-timeout", "20", "--speed-limit", "10240", "--speed-time", "30"))',
    '    if ($isDirect) {',
    '      $curlArgs.Add("--noproxy")',
    '      $curlArgs.Add("*")',
    '    } elseif (-not [string]::IsNullOrWhiteSpace($resolvedProxy)) {',
    '      $curlArgs.Add("--proxy")',
    '      $curlArgs.Add($resolvedProxy)',
    '    }',
    '    $curlArgs.Add("-o")',
    '    $curlArgs.Add($dest)',
    '    $curlArgs.Add($url)',
    '    $c = Invoke-Step ("curl.exe " + $url) $curlBin ($curlArgs.ToArray())',
    '    if ($c.code -eq 0 -and (Test-Path $dest)) { return $true }',
    '  }',
    '  try {',
    '    if (Test-Path $dest) { Remove-Item -Force $dest -ErrorAction SilentlyContinue }',
    '    if ($isDirect) {',
    '      $prevWebProxy = [System.Net.WebRequest]::DefaultWebProxy',
    '      try {',
    '        [System.Net.WebRequest]::DefaultWebProxy = $null',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing',
    '      } finally {',
    '        [System.Net.WebRequest]::DefaultWebProxy = $prevWebProxy',
    '      }',
    '    } elseif (-not [string]::IsNullOrWhiteSpace($resolvedProxy)) {',
    '      $proxyUriObj = [System.Uri]$resolvedProxy',
    '      $proxyBase = $proxyUriObj.Scheme + "://" + $proxyUriObj.Authority',
    '      if (-not [string]::IsNullOrEmpty($proxyUriObj.UserInfo)) {',
    '        $userInfoParts = $proxyUriObj.UserInfo.Split([char[]]@(\':\'), 2)',
    '        $proxyUser = [System.Uri]::UnescapeDataString($userInfoParts[0])',
    '        $proxyPass = if ($userInfoParts.Length -gt 1) { [System.Uri]::UnescapeDataString($userInfoParts[1]) } else { "" }',
    '        $secPass = if ([string]::IsNullOrEmpty($proxyPass)) { New-Object System.Security.SecureString } else { ConvertTo-SecureString $proxyPass -AsPlainText -Force }',
    '        $proxyCred = New-Object System.Management.Automation.PSCredential($proxyUser, $secPass)',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase -ProxyCredential $proxyCred',
    '      } else {',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase',
    '      }',
    '    } else {',
    '      Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing',
    '    }',
    '    return (Test-Path $dest)',
    '  } catch {',
    '    Add-Log ("Invoke-WebRequest failed: " + $_.Exception.Message)',
    '    return $false',
    '  }',
    '}',
    '',
    'function Invoke-WithWslUpdateProxy([scriptblock]$action) {',
    '  $applyWslProxy = ($wslUpdateDirect -or -not [string]::IsNullOrWhiteSpace($wslUpdateProxyUrl))',
    '  if (-not $applyWslProxy) { return (& $action) }',
    '  $proxyEnvNames = @("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")',
    '  $savedProxyEnv = @{}',
    '  foreach ($k in $proxyEnvNames) {',
    '    $savedProxyEnv[$k] = [System.Environment]::GetEnvironmentVariable($k, "Process")',
    '  }',
    '  try {',
    '    if ($wslUpdateDirect) {',
    '      foreach ($k in $proxyEnvNames) { [System.Environment]::SetEnvironmentVariable($k, $null, "Process") }',
    '    } else {',
    '      [System.Environment]::SetEnvironmentVariable("HTTP_PROXY", $wslUpdateProxyUrl, "Process")',
    '      [System.Environment]::SetEnvironmentVariable("HTTPS_PROXY", $wslUpdateProxyUrl, "Process")',
    '      [System.Environment]::SetEnvironmentVariable("ALL_PROXY", $wslUpdateProxyUrl, "Process")',
    '      $noProxyVal = if ([string]::IsNullOrWhiteSpace($wslUpdateNoProxy)) { $null } else { $wslUpdateNoProxy }',
    '      [System.Environment]::SetEnvironmentVariable("NO_PROXY", $noProxyVal, "Process")',
    '    }',
    '    return (& $action)',
    '  } finally {',
    '    foreach ($k in $proxyEnvNames) {',
    '      [System.Environment]::SetEnvironmentVariable($k, $savedProxyEnv[$k], "Process")',
    '    }',
    '  }',
    '}',
  ];
}

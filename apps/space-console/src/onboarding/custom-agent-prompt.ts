export const MCP_TOKEN_PLACEHOLDER = '<YOUR_HI0_TOKEN>';

export function pickDefaultCustomAgentName(existingNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const raw of existingNames) {
    const clean = raw.trim().toLowerCase();
    if (clean) taken.add(clean);
  }
  const base = 'Custom Agent';
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${Date.now() % 1000}`;
}

export function resolveMcpEndpoint(origin?: string): string {
  const fallbackOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:17700';
  const baseOrigin = (origin || fallbackOrigin).replace(/\/+$/, '');
  return `${baseOrigin}/mcp`;
}

/**
 * Builds standard Streamable HTTP MCP JSON config for any MCP-compatible client.
 * Never embeds a raw bearer token unless `includeToken: true` is explicitly toggled by the user.
 */
export function buildStandardMcpConfigJson(options?: {
  origin?: string;
  token?: string | null;
  includeToken?: boolean;
}): string {
  const endpoint = resolveMcpEndpoint(options?.origin);
  const bearerValue =
    options?.includeToken && options?.token ? options.token : MCP_TOKEN_PLACEHOLDER;
  return JSON.stringify(
    {
      mcpServers: {
        hi0: {
          type: 'http',
          url: endpoint,
          headers: {
            Authorization: `Bearer ${bearerValue}`,
          },
        },
      },
    },
    null,
    2,
  );
}

/**
 * Builds an instruction snippet for connecting a custom/other AI client.
 * Security: omits raw bearer tokens by default (uses `<YOUR_HI0_TOKEN>`) unless
 * `includeToken: true` is explicitly selected by the user.
 */
export function buildCustomAgentConnectPrompt(options: {
  origin?: string;
  token?: string | null;
  includeToken?: boolean;
  locale: string;
}): string {
  const endpoint = resolveMcpEndpoint(options.origin);
  const bearerValue =
    options.includeToken && options.token ? options.token : MCP_TOKEN_PLACEHOLDER;
  const isZh = options.locale.startsWith('zh');

  if (isZh) {
    return [
      '请接入我本地运行的 Hi0 Computer 隔离桌面环境，按以下任一种方式完成连接：',
      `1. 如果你支持管理自己的 MCP 配置：添加名为 "hi0" 的 Streamable HTTP MCP 服务，URL 为 ${endpoint}，请求头 Authorization: Bearer ${bearerValue}（若本机存在 ~/.agents/skills/hi0-computer/SKILL.md，一并读取）。`,
      `2. 如果你没有 MCP 配置文件，也可直接通过 HTTP POST（JSON-RPC 2.0）向 ${endpoint} 发送请求（带上述 Authorization 头），调用 tools/list 与 tools/call（如 hi0_search、hi0_execute、hi0_screenshot、human_takeover）。`,
      '',
      '现在请立即向该地址发送一次 initialize 和 tools/list 请求完成握手验证，并告诉我已成功接入，列出可用工具。',
    ].join('\n');
  }

  return [
    'Connect to my local Hi0 Computer sandboxed desktop environment using whichever method you support:',
    `1. If you manage your own MCP configuration: register a Streamable HTTP MCP server named "hi0" pointing to ${endpoint} with header Authorization: Bearer ${bearerValue} (and read ~/.agents/skills/hi0-computer/SKILL.md if present).`,
    `2. If you do not use MCP config files, call ${endpoint} directly via JSON-RPC 2.0 HTTP POST requests with that Authorization header for tools/list and tools/call (e.g. hi0_search, hi0_execute, hi0_screenshot, human_takeover).`,
    '',
    'Run an initialize and tools/list request against that endpoint right now to verify the handshake, then confirm the connection.',
  ].join('\n');
}

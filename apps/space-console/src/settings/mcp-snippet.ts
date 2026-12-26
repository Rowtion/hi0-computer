export type SettingsMcpSnippetFormat = 'standard' | 'vscode' | 'zed' | 'goose';

/**
 * Builds a ready-to-paste Streamable HTTP MCP snippet with a live per-client
 * Bearer token in standard `mcpServers` JSON, VS Code `servers` JSON,
 * Zed `context_servers` JSON, or Goose `extensions` YAML format.
 */
export function buildAuthenticatedMcpSnippet(
  format: SettingsMcpSnippetFormat,
  endpoint: string,
  token: string,
): string {
  const cleanEndpoint = endpoint.trim();
  const cleanToken = token.trim();
  const authHeader = `Bearer ${cleanToken}`;
  const serverEntry = {
    type: 'http',
    url: cleanEndpoint,
    headers: {
      Authorization: authHeader,
    },
  };

  if (format === 'vscode') {
    return JSON.stringify(
      {
        servers: {
          hi0: serverEntry,
        },
      },
      null,
      2,
    );
  }

  if (format === 'zed') {
    return JSON.stringify(
      {
        context_servers: {
          hi0: {
            url: cleanEndpoint,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      },
      null,
      2,
    );
  }

  if (format === 'goose') {
    return [
      'extensions:',
      '  hi0:',
      '    name: hi0',
      '    type: streamable_http',
      `    uri: ${JSON.stringify(cleanEndpoint)}`,
      '    enabled: true',
      '    headers:',
      `      Authorization: ${JSON.stringify(authHeader)}`,
    ].join('\n');
  }

  return JSON.stringify(
    {
      mcpServers: {
        hi0: serverEntry,
      },
    },
    null,
    2,
  );
}

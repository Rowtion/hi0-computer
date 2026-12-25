export type SettingsMcpSnippetFormat = 'standard' | 'vscode';

/**
 * Builds a ready-to-paste Streamable HTTP MCP JSON snippet with a live per-client
 * Bearer token in either standard `mcpServers` format or VS Code `servers` format.
 */
export function buildAuthenticatedMcpSnippet(
  format: SettingsMcpSnippetFormat,
  endpoint: string,
  token: string,
): string {
  const cleanEndpoint = endpoint.trim();
  const cleanToken = token.trim();
  const serverEntry = {
    type: 'http',
    url: cleanEndpoint,
    headers: {
      Authorization: `Bearer ${cleanToken}`,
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

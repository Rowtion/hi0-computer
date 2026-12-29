import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactSecretText } from '../redaction.js';
import type {
  ExternalMcpServerSecrets,
  ExternalMcpTransport,
  UpsertExternalMcpServerInput,
} from './connector-vault.js';
import type { ExternalMcpDraftConfig } from './external-mcp-manager.js';
import type { ConnectorSubsystem } from './index.js';

export interface ExternalMcpHttpRouteDeps {
  connectors: ConnectorSubsystem;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

function parseTransport(raw: unknown): ExternalMcpTransport | null {
  if (raw === 'stdio' || raw === 'streamable-http' || raw === 'sse') {
    return raw;
  }
  return null;
}

function parseStringArgs(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else {
          current += ch;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
      } else {
        current += ch;
      }
    }
    if (current) tokens.push(current);
    return tokens;
  }
  return undefined;
}

function parseStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== 'string') continue;
    out[key] = v;
  }
  return out;
}

function parseSecretsFromBody(body: Record<string, unknown>): ExternalMcpServerSecrets | undefined {
  const nested =
    body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
      ? (body.secrets as Record<string, unknown>)
      : null;

  const env = parseStringMap(nested?.env ?? body.env);
  const headers = parseStringMap(nested?.headers ?? body.headers);
  const rawBearer =
    typeof nested?.bearerToken === 'string'
      ? nested.bearerToken
      : typeof body.bearerToken === 'string'
        ? body.bearerToken
        : undefined;

  if (env === undefined && headers === undefined && rawBearer === undefined) {
    return undefined;
  }
  return {
    ...(env !== undefined ? { env } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(rawBearer !== undefined ? { bearerToken: rawBearer } : {}),
  };
}

function sendExternalMcpError(
  sendJson: ExternalMcpHttpRouteDeps['sendJson'],
  res: ServerResponse,
  err: unknown,
  fallbackStatus = 400,
): void {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const status = /not found/i.test(rawMsg) ? 404 : fallbackStatus;
  sendJson(res, status, {
    ok: false,
    error: redactSecretText(rawMsg),
  });
}

/**
 * Handles authenticated outbound MCP server routes:
 * - `GET /api/mcp/servers`
 * - `POST /api/mcp/servers`
 * - `POST /api/mcp/servers/test`
 * - `GET /api/mcp/servers/:id`
 * - `PUT | PATCH /api/mcp/servers/:id`
 * - `DELETE /api/mcp/servers/:id`
 * - `POST /api/mcp/servers/:id/toggle`
 * - `POST /api/mcp/servers/:id/test`
 * - `GET | POST /api/mcp/servers/:id/tools`
 */
export async function handleExternalMcpRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ExternalMcpHttpRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/mcp/servers')) {
    return false;
  }

  const { connectors, readJsonBody, sendJson } = deps;
  const manager = connectors.externalMcp;

  // GET /api/mcp/servers
  if (method === 'GET' && pathname === '/api/mcp/servers') {
    sendJson(res, 200, {
      ok: true,
      servers: manager.listServers(),
    });
    return true;
  }

  // POST /api/mcp/servers/test (ephemeral test for unsaved draft config)
  if (method === 'POST' && pathname === '/api/mcp/servers/test') {
    try {
      const body = await readJsonBody(req);
      const transport = parseTransport(body.transport);
      if (!transport) {
        sendJson(res, 400, {
          ok: false,
          error: 'Valid transport ("stdio", "streamable-http", or "sse") is required.',
        });
        return true;
      }
      const draft: ExternalMcpDraftConfig = {
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
        transport,
        ...(typeof body.command === 'string' ? { command: body.command } : {}),
        ...(body.args !== undefined ? { args: parseStringArgs(body.args) } : {}),
        ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(parseSecretsFromBody(body) ? { secrets: parseSecretsFromBody(body) } : {}),
      };
      const result = await manager.testServer(draft);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendExternalMcpError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/mcp/servers
  if (method === 'POST' && pathname === '/api/mcp/servers') {
    try {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const transport = parseTransport(body.transport);
      if (!name || !transport) {
        sendJson(res, 400, {
          ok: false,
          error: 'Server name and valid transport ("stdio", "streamable-http", or "sse") are required.',
        });
        return true;
      }
      const input: UpsertExternalMcpServerInput = {
        name,
        transport,
        ...(typeof body.slug === 'string' && body.slug.trim() ? { slug: body.slug.trim() } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.requireApprovalForWrites === 'boolean'
          ? { requireApprovalForWrites: body.requireApprovalForWrites }
          : {}),
        ...(typeof body.command === 'string' ? { command: body.command } : {}),
        ...(body.args !== undefined ? { args: parseStringArgs(body.args) } : {}),
        ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
        ...(typeof body.url === 'string' ? { url: body.url } : {}),
        ...(parseSecretsFromBody(body) ? { secrets: parseSecretsFromBody(body) } : {}),
      };
      const server = await manager.createServer(input);
      sendJson(res, 201, {
        ok: true,
        server,
        servers: manager.listServers(),
      });
    } catch (err) {
      sendExternalMcpError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/mcp/servers/:id/test
  const testMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/test$/);
  if (method === 'POST' && testMatch) {
    try {
      const id = decodeURIComponent(testMatch[1]!);
      const result = await manager.testServer(id);
      sendJson(res, result.ok ? 200 : 400, {
        ...result,
        servers: manager.listServers(),
      });
    } catch (err) {
      sendExternalMcpError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/mcp/servers/:id/toggle
  const toggleMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/toggle$/);
  if (method === 'POST' && toggleMatch) {
    try {
      const id = decodeURIComponent(toggleMatch[1]!);
      const existing = manager.getServer(id);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: `External MCP server "${id}" not found.` });
        return true;
      }
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const nextEnabled =
        typeof body.enabled === 'boolean' ? body.enabled : !existing.enabled;
      const server = await manager.toggleServer(id, nextEnabled);
      sendJson(res, 200, {
        ok: true,
        server,
        servers: manager.listServers(),
      });
    } catch (err) {
      sendExternalMcpError(sendJson, res, err);
    }
    return true;
  }

  // GET | POST /api/mcp/servers/:id/tools
  const toolsMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)\/tools$/);
  if ((method === 'GET' || method === 'POST') && toolsMatch) {
    try {
      const id = decodeURIComponent(toolsMatch[1]!);
      const existing = manager.getServer(id);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: `External MCP server "${id}" not found.` });
        return true;
      }
      if (method === 'POST' || url.searchParams.get('refresh') === '1') {
        const refreshed = await manager.refreshServerTools(id);
        sendJson(res, 200, {
          ok: true,
          server: refreshed.server,
          tools: refreshed.tools,
          servers: manager.listServers(),
        });
      } else {
        sendJson(res, 200, {
          ok: true,
          server: existing,
          tools: manager.listServerTools(id),
        });
      }
    } catch (err) {
      sendExternalMcpError(sendJson, res, err);
    }
    return true;
  }

  // GET | PUT | PATCH | DELETE /api/mcp/servers/:id
  const itemMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]!);

    if (method === 'GET') {
      const server = manager.getServer(id);
      if (!server) {
        sendJson(res, 404, { ok: false, error: `External MCP server "${id}" not found.` });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        server,
        tools: manager.listServerTools(id),
      });
      return true;
    }

    if (method === 'PUT' || method === 'PATCH') {
      try {
        const body = await readJsonBody(req);
        const transport =
          body.transport !== undefined ? parseTransport(body.transport) : undefined;
        if (body.transport !== undefined && !transport) {
          sendJson(res, 400, {
            ok: false,
            error: 'Valid transport ("stdio", "streamable-http", or "sse") is required.',
          });
          return true;
        }
        const server = await manager.updateServer(id, {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
          ...(transport ? { transport } : {}),
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(typeof body.requireApprovalForWrites === 'boolean'
            ? { requireApprovalForWrites: body.requireApprovalForWrites }
            : {}),
          ...(typeof body.command === 'string' ? { command: body.command } : {}),
          ...(body.args !== undefined ? { args: parseStringArgs(body.args) } : {}),
          ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          ...(typeof body.url === 'string' ? { url: body.url } : {}),
          ...(parseSecretsFromBody(body) ? { secrets: parseSecretsFromBody(body) } : {}),
          ...(typeof body.replaceSecrets === 'boolean'
            ? { replaceSecrets: body.replaceSecrets }
            : {}),
        });
        sendJson(res, 200, {
          ok: true,
          server,
          servers: manager.listServers(),
        });
      } catch (err) {
        sendExternalMcpError(sendJson, res, err);
      }
      return true;
    }

    if (method === 'DELETE') {
      try {
        const deleted = await manager.deleteServer(id);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: `External MCP server "${id}" not found.` });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          deleted: true,
          servers: manager.listServers(),
        });
      } catch (err) {
        sendExternalMcpError(sendJson, res, err);
      }
      return true;
    }
  }

  return false;
}

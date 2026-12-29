#!/usr/bin/env node
/**
 * Hi0 Design System Local Read-Only HTTP MCP Registry (`pnpm design:mcp`)
 *
 * Exposes canonical Cloud × Abyss + M3 Gemini tokens, UI primitive component metadata,
 * and DESIGN.md guardrails over a strictly read-only loopback HTTP MCP JSON-RPC endpoint
 * (`127.0.0.1`), allowing coding agents and design workflows to query live SSOT specs
 * without drifting onto stale hardcoded values.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultPkgRoot = resolve(__dirname, '..');
const defaultRepoRoot = resolve(defaultPkgRoot, '..', '..');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;

function isAllowedLoopbackHost(hostHeader, boundPort) {
  const clean = String(hostHeader ?? '').trim();
  if (!clean) return false;
  const m = LOOPBACK_HOST_RE.exec(clean);
  if (!m) return false;
  if (boundPort > 0) {
    const port = m[2] ? Number(m[2]) : 80;
    return port === boundPort;
  }
  return true;
}

function isLoopbackOrigin(originHeader, boundPort) {
  if (!originHeader) return true;
  if (String(originHeader).trim().toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(String(originHeader));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return false;
    if (boundPort > 0) {
      const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      return effectivePort === boundPort;
    }
    return true;
  } catch {
    return false;
  }
}

export function buildDesignRegistryCatalog({
  pkgRoot = defaultPkgRoot,
  repoRoot = defaultRepoRoot,
} = {}) {
  const tokensPath = resolve(pkgRoot, 'tokens.json');
  const designMdPath = resolve(pkgRoot, 'DESIGN.md');
  const tokens = JSON.parse(readFileSync(tokensPath, 'utf8'));
  const designMd = existsSync(designMdPath) ? readFileSync(designMdPath, 'utf8') : '';

  const uiDir = resolve(repoRoot, 'apps/space-console/src/ui');
  const components = [];
  if (existsSync(uiDir)) {
    for (const ent of readdirSync(uiDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!ent.isFile() || !/\.(ts|tsx)$/.test(ent.name)) continue;
      const full = resolve(uiDir, ent.name);
      const src = readFileSync(full, 'utf8');
      const exportsFound = [];
      for (const m of src.matchAll(
        /export\s+(?:async\s+)?(?:function|const|class|type|interface)\s+([A-Za-z0-9_]+)/g,
      )) {
        exportsFound.push(m[1]);
      }
      for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const item of m[1].split(',')) {
          const clean = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
          if (clean) exportsFound.push(clean);
        }
      }
      components.push({
        file: relative(repoRoot, full).replace(/\\/g, '/'),
        name: ent.name,
        exports: [...new Set(exportsFound)].sort(),
        source: src,
      });
    }
  }

  const guardrails = {
    system: tokens.meta?.name ?? 'Hi0 Cloud × Abyss + M3 Gemini System',
    version: tokens.meta?.version ?? '3.0.0',
    northStar: tokens.meta?.northStar ?? '',
    rules: [
      'Zero raw backdrop-filter: blur(...) literals (glassBlur: 0px for standard cards; floating OS shell overlays use the sanctioned --hi0-os-surface-blur token: blur(24px) saturate(155%))',
      'Zero nested :is(:has()):has() or :has(:has()) CSS combinator selectors',
      'Use canonical src/ui primitives and --hi0-* / --md-sys-* tokens (no raw colors or px border-radius)',
      'WCAG AA >= 4.5:1 text contrast on both Cloud (light) and Abyss (dark) surfaces',
      'Zero AI sparkle cliché icons (Sparkles / ✨) and zero idle pulse animations',
      '1:1 zh-Hans and en i18n key parity',
    ],
  };

  return { tokens, designMd, components, guardrails, uiDir };
}

export function handleDesignMcpRpc(rpcRequest, catalog) {
  if (!rpcRequest || typeof rpcRequest !== 'object' || Array.isArray(rpcRequest)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC request' },
    };
  }
  const id = rpcRequest.id ?? null;
  const method = rpcRequest.method;
  const params = rpcRequest.params && typeof rpcRequest.params === 'object' ? rpcRequest.params : {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: 'hi0-design-system-registry',
          version: catalog.tokens.meta?.version ?? '3.0.0',
        },
      },
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'design_get_tokens',
            description:
              'Read canonical Hi0 Cloud × Abyss + M3 Gemini design tokens (optionally filtered by section or theme).',
            inputSchema: {
              type: 'object',
              properties: {
                section: {
                  type: 'string',
                  description: 'Optional top-level tokens.json key (e.g. "themes", "m3", "space", "radius", "signature")',
                },
                theme: {
                  type: 'string',
                  enum: ['light', 'dark'],
                  description: 'Optional theme filter when reading themes',
                },
              },
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
          {
            name: 'design_list_components',
            description: 'List canonical UI primitive files and exported symbols from apps/space-console/src/ui.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Optional case-insensitive filter by symbol or file name' },
              },
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
          {
            name: 'design_get_component',
            description: 'Read canonical UI primitive source code from apps/space-console/src/ui by filename or exported symbol.',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Component filename (e.g. "Button.tsx") or exported symbol (e.g. "Button")' },
              },
              required: ['name'],
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
          {
            name: 'design_get_guardrails',
            description: 'Read canonical Cloud × Abyss + M3 Gemini guardrails and DESIGN.md guidance.',
            inputSchema: {
              type: 'object',
              properties: {
                includeFullDoc: { type: 'boolean', description: 'Include full DESIGN.md markdown text' },
              },
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
        ],
      },
    };
  }

  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    if (name === 'design_get_tokens') {
      let data = catalog.tokens;
      if (typeof args.theme === 'string' && (args.theme === 'light' || args.theme === 'dark')) {
        data = {
          meta: catalog.tokens.meta,
          signature: catalog.tokens.signature,
          theme: args.theme,
          tokens: catalog.tokens.themes?.[args.theme] ?? null,
        };
      } else if (typeof args.section === 'string' && args.section in catalog.tokens) {
        data = { [args.section]: catalog.tokens[args.section] };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      };
    }

    if (name === 'design_list_components') {
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const filtered = (q
        ? catalog.components.filter(
            (c) =>
              c.file.toLowerCase().includes(q) ||
              c.exports.some((sym) => sym.toLowerCase().includes(q)),
          )
        : catalog.components
      ).map(({ file, exports }) => ({ file, exports }));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(filtered, null, 2) }],
          structuredContent: { components: filtered },
        },
      };
    }

    if (name === 'design_get_component') {
      const target = typeof args.name === 'string' ? args.name.trim() : '';
      if (!target || target.includes('..') || target.includes('/') || target.includes('\\')) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid component name (must be a canonical ui/ filename or symbol)' },
        };
      }
      const lower = target.toLowerCase();
      const match = catalog.components.find(
        (c) =>
          c.name.toLowerCase() === lower ||
          c.name.toLowerCase() === `${lower}.tsx` ||
          c.name.toLowerCase() === `${lower}.ts` ||
          c.exports.some((sym) => sym.toLowerCase() === lower),
      );
      if (!match) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Component not found in canonical UI registry: ${target}` },
        };
      }
      // Double-check containment inside canonical uiDir
      const resolvedFile = resolve(catalog.uiDir, match.name);
      if (!resolvedFile.startsWith(`${catalog.uiDir}${sep}`)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Component path outside canonical UI directory' },
        };
      }
      const payload = { file: match.file, exports: match.exports, source: match.source };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: match.source }],
          structuredContent: payload,
        },
      };
    }

    if (name === 'design_get_guardrails') {
      const payload = {
        ...catalog.guardrails,
        ...(args.includeFullDoc === true ? { designMd: catalog.designMd } : {}),
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown design registry tool: ${name}` },
    };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: 'hi0://design-system/tokens.json',
            name: 'Hi0 Design Tokens (Cloud × Abyss + M3 Gemini)',
            mimeType: 'application/json',
          },
          {
            uri: 'hi0://design-system/DESIGN.md',
            name: 'Hi0 Design System Specification',
            mimeType: 'text/markdown',
          },
          {
            uri: 'hi0://design-system/components.json',
            name: 'Hi0 Canonical UI Primitive Registry',
            mimeType: 'application/json',
          },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    const uri = typeof params.uri === 'string' ? params.uri : '';
    if (uri === 'hi0://design-system/tokens.json') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(catalog.tokens, null, 2),
            },
          ],
        },
      };
    }
    if (uri === 'hi0://design-system/DESIGN.md') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'text/markdown', text: catalog.designMd }],
        },
      };
    }
    if (uri === 'hi0://design-system/components.json') {
      const summary = catalog.components.map(({ file, exports }) => ({ file, exports }));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(summary, null, 2),
            },
          ],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32002, message: `Resource not found: ${uri}` },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

export function createDesignRegistryServer({
  pkgRoot = defaultPkgRoot,
  repoRoot = defaultRepoRoot,
} = {}) {
  const catalog = buildDesignRegistryCatalog({ pkgRoot, repoRoot });
  const server = createServer((req, res) => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr && typeof addr.port === 'number' ? addr.port : 0;
    const hostHeader = String(req.headers.host ?? '').trim();
    if (!isAllowedLoopbackHost(hostHeader, boundPort)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: non-loopback or mismatched-port Host header rejected' }));
      return;
    }
    const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: cross-site request rejected' }));
      return;
    }
    const originHeader = req.headers.origin;
    if (originHeader && !isLoopbackOrigin(originHeader, boundPort)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: cross-origin or cross-port request rejected' }));
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          readonly: true,
          system: catalog.guardrails.system,
          version: catalog.guardrails.version,
        }),
      );
      return;
    }

    if (req.method !== 'POST' || (urlPath !== '/mcp' && urlPath !== '/')) {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Read-only MCP endpoint accepts POST /mcp or GET /health' }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }),
        );
        return;
      }
      const reply = handleDesignMcpRpc(parsed, catalog);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });

  return { server, catalog };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const port = Number(process.env.HI0_DESIGN_MCP_PORT ?? '4318');
  const { server } = createDesignRegistryServer();
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`[hi0-design-mcp] Read-only Design Registry listening at http://127.0.0.1:${actualPort}/mcp`);
  });
}

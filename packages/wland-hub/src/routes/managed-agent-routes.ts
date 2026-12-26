import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_AGENT_BLUEPRINT_ID,
  isValidScreenshotFilename,
  isValidScreenshotSessionId,
  MAX_AGENT_SYSTEM_PROMPT_CHARS,
  MAX_USER_PROFILE_ENTRIES,
  MAX_USER_PROFILE_FACT_CHARS,
  mintCustomProfileId,
  normalizeRelayProtocol,
  type DesktopCustomizationPatch,
} from '@hi0/managed-agent';
import {
  MANAGED_TASK_PRIORITIES,
  type ManagedAgentsListResponse,
  type ManagedEffortMode,
  type ManagedInputMode,
  type ManagedProviderId,
  type ManagedQueuedTaskStatus,
  type ManagedRelayProtocol,
  type ManagedScheduleMisfirePolicy,
  type ManagedSessionEvent,
  type ManagedTaskPriority,
  type ManagedTaskScheduleStatus,
  type ManagedTaskScheduleType,
} from '@hi0/protocol';
import {
  isValidManagedEffortMode,
  isValidManagedProviderId,
  type ManagedAgentHost,
  type ManagedOAuthProviderId,
  type ManagedPromptImageInput,
} from '../managed-agent-host.js';

export const DEFAULT_MANAGED_SSE_HEARTBEAT_MS = 15_000;

const VALID_INPUT_MODES = new Set<ManagedInputMode>([
  'auto',
  'prompt',
  'steer',
  'followup',
  'ask',
]);
const VALID_PRIORITIES = new Set<string>(MANAGED_TASK_PRIORITIES);

function parsePriorityInput(raw: unknown): ManagedTaskPriority | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  return VALID_PRIORITIES.has(upper) ? (upper as ManagedTaskPriority) : undefined;
}

function parseOptionalEpochMs(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string') {
    const num = Number(raw);
    if (Number.isFinite(num)) return Math.floor(num);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  return undefined;
}

export interface ManagedAgentRouteDeps {
  host: ManagedAgentHost;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  sseHeartbeatMs?: number;
}

export interface ManagedAgentRouteController {
  handleRequest: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
  activeSseClientCount: () => number;
  close: () => void;
}

function parseOAuthProvider(body: Record<string, unknown>): ManagedOAuthProviderId | null {
  const raw =
    typeof body.provider === 'string'
      ? body.provider.trim()
      : typeof body.providerId === 'string'
        ? body.providerId.trim()
        : '';
  if (raw === 'codex' || raw === 'grok') return raw;
  return null;
}

function parseImagesInput(raw: unknown): ManagedPromptImageInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const parsed: ManagedPromptImageInput[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const data = typeof obj.data === 'string' ? obj.data.trim() : '';
    const mimeRaw =
      typeof obj.mimeType === 'string'
        ? obj.mimeType.trim()
        : typeof obj.mediaType === 'string'
          ? obj.mediaType.trim()
          : 'image/png';
    if (!data || !mimeRaw.startsWith('image/')) continue;
    parsed.push({ mimeType: mimeRaw, data });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseAnswersRecord(raw: unknown): Record<string, string | string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'string') {
      result[key] = val;
    } else if (Array.isArray(val)) {
      result[key] = val.filter((v): v is string => typeof v === 'string');
    }
  }
  return result;
}

function parseOptionalRelayProtocol(raw: unknown): ManagedRelayProtocol | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const low = raw.trim().toLowerCase();
  if (low === 'anthropic-messages' || low === 'anthropic' || low === 'messages') {
    return 'anthropic-messages';
  }
  if (
    low === 'openai-chat-completions' ||
    low === 'openai' ||
    low === 'chat-completions'
  ) {
    return 'openai-chat-completions';
  }
  return undefined;
}

function sendErrorFromException(
  sendJson: ManagedAgentRouteDeps['sendJson'],
  res: ServerResponse,
  err: unknown,
): void {
  const statusObj = err as { statusCode?: number; message?: string };
  const status =
    typeof statusObj?.statusCode === 'number' &&
    statusObj.statusCode >= 400 &&
    statusObj.statusCode < 600
      ? statusObj.statusCode
      : 400;
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, status, { ok: false, error: message });
}

type SharedSseFrameGetter = (namedEvents: boolean) => string;

function createSharedSseFrameGetter(ev: ManagedSessionEvent): SharedSseFrameGetter {
  let serializedPayload: string | null = null;
  let defaultFrame: string | null = null;
  let namedFrame: string | null = null;
  return (namedEvents: boolean): string => {
    if (namedEvents) {
      if (namedFrame === null) {
        if (serializedPayload === null) {
          serializedPayload = JSON.stringify(ev);
        }
        namedFrame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${serializedPayload}\n\n`;
      }
      return namedFrame;
    }
    if (defaultFrame === null) {
      if (serializedPayload === null) {
        serializedPayload = JSON.stringify(ev);
      }
      defaultFrame = `id: ${ev.seq}\ndata: ${serializedPayload}\n\n`;
    }
    return defaultFrame;
  };
}

export function createManagedAgentRouteController(
  deps: ManagedAgentRouteDeps,
): ManagedAgentRouteController {
  const { host, readJsonBody, sendJson } = deps;
  const heartbeatMs = Math.max(100, deps.sseHeartbeatMs ?? DEFAULT_MANAGED_SSE_HEARTBEAT_MS);
  const activeSseCleanups = new Set<() => void>();
  const sseSubscribers = new Set<
    (ev: ManagedSessionEvent, getFrame: SharedSseFrameGetter) => void
  >();
  let unsubscribeSharedEvents: (() => void) | null = null;

  const subscribeSharedEvents = (
    listener: (ev: ManagedSessionEvent, getFrame: SharedSseFrameGetter) => void,
  ): (() => void) => {
    sseSubscribers.add(listener);
    if (unsubscribeSharedEvents === null) {
      unsubscribeSharedEvents = host.subscribeEvents((ev) => {
        if (sseSubscribers.size === 0) return;
        const getFrame = createSharedSseFrameGetter(ev);
        for (const subscriber of [...sseSubscribers]) {
          subscriber(ev, getFrame);
        }
      });
    }
    return () => {
      sseSubscribers.delete(listener);
      if (sseSubscribers.size === 0 && unsubscribeSharedEvents !== null) {
        const unsub = unsubscribeSharedEvents;
        unsubscribeSharedEvents = null;
        unsub();
      }
    };
  };

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/managed/') && pathname !== '/api/managed') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    // GET /api/managed/status
    if (method === 'GET' && pathname === '/api/managed/status') {
      sendJson(res, 200, host.getStatus());
      return true;
    }

    // GET / POST /api/managed/agents
    if (pathname === '/api/managed/agents') {
      if (method === 'GET') {
        const payload: ManagedAgentsListResponse = {
          ok: true,
          agents: host.listAgents(),
          defaultAgentId: host.getDefaultAgentId(),
          maxSystemPromptChars: MAX_AGENT_SYSTEM_PROMPT_CHARS,
        };
        sendJson(res, 200, payload);
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const description = typeof body.description === 'string' ? body.description.trim() : '';
          const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : '';
          if (!name) {
            sendJson(res, 400, { ok: false, error: 'Agent profile name is required.' });
            return true;
          }
          if (systemPrompt.length > MAX_AGENT_SYSTEM_PROMPT_CHARS) {
            sendJson(res, 400, {
              ok: false,
              error: `System instructions exceed the maximum length of ${MAX_AGENT_SYSTEM_PROMPT_CHARS} characters.`,
            });
            return true;
          }
          const rawId = typeof body.id === 'string' ? body.id.trim() : '';
          const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 32);
          const id = rawId || `agent_${slug || 'profile'}_${randomBytes(3).toString('hex')}`;
          if (id === DEFAULT_AGENT_BLUEPRINT_ID) {
            sendJson(res, 400, {
              ok: false,
              error: 'Cannot overwrite the built-in default-operator blueprint.',
            });
            return true;
          }
          const agent = host.upsertAgent({ id, name, description, systemPrompt });
          if (body.setDefault === true) {
            host.setDefaultAgentId(agent.id);
          }
          sendJson(res, 201, {
            ok: true,
            agent,
            defaultAgentId: host.getDefaultAgentId(),
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // PUT / DELETE / GET /api/managed/agents/:id
    const agentMatch = /^\/api\/managed\/agents\/([^/]+)$/.exec(pathname);
    if (agentMatch) {
      const agentId = decodeURIComponent(agentMatch[1]);
      if (method === 'GET') {
        const agent = host.getAgent(agentId);
        if (!agent) {
          sendJson(res, 404, { ok: false, error: `Agent profile not found: ${agentId}` });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          agent,
          defaultAgentId: host.getDefaultAgentId(),
        });
        return true;
      }
      if (method === 'PUT') {
        try {
          const existing = host.getAgent(agentId);
          if (!existing) {
            sendJson(res, 404, { ok: false, error: `Agent profile not found: ${agentId}` });
            return true;
          }
          const body = await readJsonBody(req);
          if (existing.isBuiltin || agentId === DEFAULT_AGENT_BLUEPRINT_ID) {
            const wantsFieldEdit =
              (typeof body.name === 'string' && body.name.trim() !== existing.name) ||
              (typeof body.description === 'string' &&
                body.description.trim() !== existing.description) ||
              (typeof body.systemPrompt === 'string' &&
                body.systemPrompt !== existing.systemPrompt);
            if (wantsFieldEdit) {
              sendJson(res, 400, {
                ok: false,
                error: 'Cannot modify the built-in default-operator blueprint.',
              });
              return true;
            }
            if (body.setDefault === true) {
              host.setDefaultAgentId(existing.id);
            }
            sendJson(res, 200, {
              ok: true,
              agent: existing,
              defaultAgentId: host.getDefaultAgentId(),
            });
            return true;
          }
          const name = typeof body.name === 'string' ? body.name.trim() : existing.name;
          const description =
            typeof body.description === 'string' ? body.description.trim() : existing.description;
          const systemPrompt =
            typeof body.systemPrompt === 'string' ? body.systemPrompt : existing.systemPrompt;
          if (!name) {
            sendJson(res, 400, { ok: false, error: 'Agent profile name is required.' });
            return true;
          }
          if (systemPrompt.length > MAX_AGENT_SYSTEM_PROMPT_CHARS) {
            sendJson(res, 400, {
              ok: false,
              error: `System instructions exceed the maximum length of ${MAX_AGENT_SYSTEM_PROMPT_CHARS} characters.`,
            });
            return true;
          }
          const agent = host.upsertAgent({
            id: agentId,
            name,
            description,
            systemPrompt,
          });
          if (body.setDefault === true) {
            host.setDefaultAgentId(agent.id);
          }
          sendJson(res, 200, {
            ok: true,
            agent,
            defaultAgentId: host.getDefaultAgentId(),
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
      if (method === 'DELETE') {
        try {
          if (agentId === DEFAULT_AGENT_BLUEPRINT_ID) {
            sendJson(res, 400, {
              ok: false,
              error: 'Cannot delete the built-in default-operator blueprint.',
            });
            return true;
          }
          const deleted = host.deleteAgent(agentId);
          if (!deleted) {
            sendJson(res, 404, { ok: false, error: `Agent profile not found: ${agentId}` });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            deleted: true,
            defaultAgentId: host.getDefaultAgentId(),
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // GET / POST / DELETE /api/managed/user-profile
    if (pathname === '/api/managed/user-profile') {
      if (method === 'GET') {
        sendJson(res, 200, host.getUserProfile());
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const rawFact = typeof body.fact === 'string' ? body.fact.trim() : '';
          if (!rawFact) {
            sendJson(res, 400, { ok: false, error: 'Preference text is required.' });
            return true;
          }
          if (rawFact.length > MAX_USER_PROFILE_FACT_CHARS) {
            sendJson(res, 400, {
              ok: false,
              error: `Preference exceeds the maximum length of ${MAX_USER_PROFILE_FACT_CHARS} characters.`,
            });
            return true;
          }
          const result = host.updateUserProfile?.({ action: 'remember', fact: rawFact });
          if (!result || !result.ok) {
            sendJson(res, 400, {
              ok: false,
              error: 'Unable to save preference. Ensure the entry is non-empty.',
            });
            return true;
          }
          const added = 'added' in result ? result.added : false;
          sendJson(res, added ? 201 : 200, {
            ok: true,
            added,
            ...('fact' in result && result.fact ? { fact: result.fact } : {}),
            entries: result.entries,
            maxEntries: MAX_USER_PROFILE_ENTRIES,
            maxFactChars: MAX_USER_PROFILE_FACT_CHARS,
            path: result.path,
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
      if (method === 'DELETE') {
        try {
          let rawFact = url.searchParams.get('fact')?.trim() ?? '';
          if (!rawFact) {
            const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
            rawFact = typeof body.fact === 'string' ? body.fact.trim() : '';
          }
          if (!rawFact) {
            sendJson(res, 400, { ok: false, error: 'Preference text to delete is required.' });
            return true;
          }
          const result = host.updateUserProfile?.({ action: 'forget', fact: rawFact });
          if (!result || !result.ok) {
            sendJson(res, 400, { ok: false, error: 'Unable to delete preference.' });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            removed: 'removed' in result ? result.removed : [],
            entries: result.entries,
            maxEntries: MAX_USER_PROFILE_ENTRIES,
            maxFactChars: MAX_USER_PROFILE_FACT_CHARS,
            path: result.path,
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // GET /api/managed/desktop
    if (method === 'GET' && pathname === '/api/managed/desktop') {
      sendJson(res, 200, { ok: true, state: host.getDesktopCustomization() });
      return true;
    }

    // PUT / POST /api/managed/desktop
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/managed/desktop') {
      try {
        const body = await readJsonBody(req);
        const state = host.updateDesktopCustomization(body as DesktopCustomizationPatch);
        sendJson(res, 200, { ok: true, state });
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // GET /api/managed/desktop/events (SSE live stream for Spirit Orb & wallpaper widget blooms)
    if (method === 'GET' && pathname === '/api/managed/desktop/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      let closed = false;
      const pushState = (state: unknown) => {
        if (closed || res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify({ type: 'desktop.updated', state })}\n\n`);
      };
      pushState(host.getDesktopCustomization());
      const unsub = host.subscribeDesktopCustomization((nextState) => {
        pushState(nextState);
      });
      const heartbeat = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanupDesktopSse();
          return;
        }
        res.write(': ping\n\n');
      }, heartbeatMs);
      heartbeat.unref?.();
      const cleanupDesktopSse = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsub();
        activeSseCleanups.delete(cleanupDesktopSse);
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };
      activeSseCleanups.add(cleanupDesktopSse);
      req.on('close', cleanupDesktopSse);
      res.on('close', cleanupDesktopSse);
      return true;
    }

    // GET / POST /api/managed/catalog (and /api/managed/catalog/refresh)
    if (
      (method === 'GET' && pathname === '/api/managed/catalog') ||
      (method === 'POST' &&
        (pathname === '/api/managed/catalog' || pathname === '/api/managed/catalog/refresh'))
    ) {
      try {
        const refresh =
          method === 'POST' ||
          url.searchParams.get('refresh') === '1' ||
          url.searchParams.get('refresh') === 'true';
        const catalog = await host.getCatalog({ refresh });
        sendJson(res, 200, catalog);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // GET /api/managed/providers
    if (method === 'GET' && pathname === '/api/managed/providers') {
      sendJson(res, 200, host.getProviders());
      return true;
    }

    // PUT / POST /api/managed/providers/config
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/managed/providers/config') {
      try {
        const body = await readJsonBody(req);
        const rawProvider = body.provider ?? body.providerId ?? body.activeProvider;
        const hasProfileId = typeof body.profileId === 'string' && body.profileId.trim().length > 0;
        if (!hasProfileId && rawProvider !== undefined && !isValidManagedProviderId(rawProvider)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROVIDER',
            error: `Unsupported provider: ${String(rawProvider)}`,
          });
          return true;
        }
        if (body.effortMode !== undefined && !isValidManagedEffortMode(body.effortMode)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_EFFORT_MODE',
            error: `Invalid effortMode: ${String(body.effortMode)}`,
          });
          return true;
        }
        const parsedProtocol = parseOptionalRelayProtocol(body.protocol);
        const rawLabel =
          typeof body.label === 'string'
            ? body.label
            : typeof body.name === 'string'
              ? body.name
              : undefined;
        const resolvedProvider = isValidManagedProviderId(body.provider)
          ? (body.provider as ManagedProviderId)
          : isValidManagedProviderId(body.providerId)
            ? (body.providerId as ManagedProviderId)
            : undefined;
        const updated = await host.updateProviderConfig({
          ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          ...(isValidManagedProviderId(body.activeProvider)
            ? { activeProvider: body.activeProvider as ManagedProviderId }
            : {}),
          ...(hasProfileId ? { profileId: (body.profileId as string).trim() } : {}),
          ...(rawLabel !== undefined ? { label: rawLabel } : {}),
          ...(parsedProtocol ? { protocol: parsedProtocol } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
          ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
          ...(body.clearApiKey === true ? { clearApiKey: true } : {}),
          ...(isValidManagedEffortMode(body.effortMode)
            ? { effortMode: body.effortMode as ManagedEffortMode }
            : {}),
          ...(typeof body.setActive === 'boolean' ? { setActive: body.setActive } : {}),
        });
        sendJson(res, 200, updated);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // POST / GET /api/managed/providers/models (Live upstream model list discovery)
    if (
      (method === 'POST' || method === 'GET') &&
      pathname === '/api/managed/providers/models'
    ) {
      try {
        const body =
          method === 'POST'
            ? await readJsonBody(req)
            : {
                provider:
                  url.searchParams.get('provider') ??
                  url.searchParams.get('providerId') ??
                  undefined,
                protocol: url.searchParams.get('protocol') ?? undefined,
                baseUrl: url.searchParams.get('baseUrl') ?? undefined,
              };
        const rawProvider = body.provider ?? body.providerId ?? body.activeProvider;
        if (rawProvider !== undefined && !isValidManagedProviderId(rawProvider)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROVIDER',
            error: `Unsupported provider: ${String(rawProvider)}`,
          });
          return true;
        }
        const parsedProtocol = parseOptionalRelayProtocol(body.protocol);
        const modelsRes = await host.fetchProviderModels({
          ...(isValidManagedProviderId(body.provider)
            ? { provider: body.provider as ManagedProviderId }
            : {}),
          ...(isValidManagedProviderId(body.providerId)
            ? { providerId: body.providerId as ManagedProviderId }
            : {}),
          ...(isValidManagedProviderId(body.activeProvider)
            ? { activeProvider: body.activeProvider as ManagedProviderId }
            : {}),
          ...(parsedProtocol ? { protocol: parsedProtocol } : {}),
          ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
          ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
        });
        sendJson(res, 200, modelsRes);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // POST /api/managed/providers/test (True 2-stage /models + 1-token inference test)
    if (method === 'POST' && pathname === '/api/managed/providers/test') {
      try {
        const body = await readJsonBody(req);
        const rawProvider = body.provider ?? body.providerId ?? body.activeProvider;
        if (rawProvider !== undefined && !isValidManagedProviderId(rawProvider)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROVIDER',
            error: `Unsupported provider: ${String(rawProvider)}`,
          });
          return true;
        }
        const parsedProtocol = parseOptionalRelayProtocol(body.protocol);
        const result = await host.testProviderConnection({
          ...(isValidManagedProviderId(body.provider)
            ? { provider: body.provider as ManagedProviderId }
            : {}),
          ...(isValidManagedProviderId(body.providerId)
            ? { providerId: body.providerId as ManagedProviderId }
            : {}),
          ...(isValidManagedProviderId(body.activeProvider)
            ? { activeProvider: body.activeProvider as ManagedProviderId }
            : {}),
          ...(parsedProtocol ? { protocol: parsedProtocol } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(typeof body.baseUrl === 'string' ? { baseUrl: body.baseUrl } : {}),
          ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
          ...(typeof body.verifyInference === 'boolean'
            ? { verifyInference: body.verifyInference }
            : {}),
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // GET / POST / PUT /api/managed/providers/profiles (CC Switch Multi-Relay Profiles)
    if (pathname === '/api/managed/providers/profiles') {
      if (method === 'GET') {
        const snap = host.getProviders();
        sendJson(res, 200, {
          ok: true,
          profiles: snap.customProfiles,
          customProfiles: snap.customProfiles,
          configured: snap.configured,
          config: snap.config,
        });
        return true;
      }

      if (method === 'POST' || method === 'PUT') {
        try {
          const body = await readJsonBody(req);
          const label =
            typeof body.label === 'string' && body.label.trim()
              ? body.label.trim()
              : typeof body.name === 'string' && body.name.trim()
                ? body.name.trim()
                : '';
          const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
          if (!label || !baseUrl) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_CUSTOM_PROFILE',
              error: 'Both label and baseUrl are required for a custom relay profile.',
            });
            return true;
          }
          const protocol = normalizeRelayProtocol(body.protocol);
          const upserted = await host.upsertCustomProfile({
            ...(typeof body.id === 'string' ? { id: body.id } : {}),
            ...(typeof body.profileId === 'string' ? { profileId: body.profileId } : {}),
            label,
            protocol,
            baseUrl,
            ...(typeof body.model === 'string' ? { model: body.model } : {}),
            ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
            ...(body.clearApiKey === true ? { clearApiKey: true } : {}),
            ...(isValidManagedEffortMode(body.effortMode)
              ? { effortMode: body.effortMode as ManagedEffortMode }
              : {}),
            ...(typeof body.setActive === 'boolean' ? { setActive: body.setActive } : {}),
          });
          sendJson(res, 200, upserted);
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // PUT / PATCH / DELETE /api/managed/providers/profiles/:id
    const profileItemMatch = pathname.match(/^\/api\/managed\/providers\/profiles\/([^/]+)$/);
    if (profileItemMatch) {
      let rawProfileId: string;
      try {
        rawProfileId = decodeURIComponent(profileItemMatch[1]!).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed custom profile ID.' });
        return true;
      }
      const profileId = isValidManagedProviderId(rawProfileId)
        ? rawProfileId
        : mintCustomProfileId(rawProfileId, rawProfileId);

      if (method === 'DELETE') {
        try {
          const deleted = await host.deleteProvider(profileId);
          sendJson(res, 200, {
            ...deleted,
            id: profileId,
            profiles: deleted.customProfiles,
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (method === 'PUT' || method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const existing = host
            .getProviders()
            .customProfiles.find((p) => p.id === profileId);
          const label =
            typeof body.label === 'string' && body.label.trim()
              ? body.label.trim()
              : typeof body.name === 'string' && body.name.trim()
                ? body.name.trim()
                : existing?.label ?? profileId.slice('custom:'.length);
          const baseUrl =
            typeof body.baseUrl === 'string' && body.baseUrl.trim()
              ? body.baseUrl.trim()
              : existing?.baseUrl ?? '';
          if (!baseUrl) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_CUSTOM_PROFILE',
              error: 'baseUrl is required.',
            });
            return true;
          }
          const protocol =
            parseOptionalRelayProtocol(body.protocol) ??
            existing?.protocol ??
            'openai-chat-completions';
          const upserted = await host.upsertCustomProfile({
            id: profileId,
            profileId,
            label,
            protocol,
            baseUrl,
            ...(typeof body.model === 'string'
              ? { model: body.model }
              : existing?.model
                ? { model: existing.model }
                : {}),
            ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
            ...(body.clearApiKey === true ? { clearApiKey: true } : {}),
            ...(isValidManagedEffortMode(body.effortMode)
              ? { effortMode: body.effortMode as ManagedEffortMode }
              : {}),
            ...(typeof body.setActive === 'boolean' ? { setActive: body.setActive } : {}),
          });
          sendJson(res, 200, upserted);
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // DELETE /api/managed/providers/:id (Disconnect / remove API-key provider or custom relay profile)
    const deleteProviderMatch = pathname.match(/^\/api\/managed\/providers\/([^/]+)$/);
    if (deleteProviderMatch && method === 'DELETE') {
      let targetId: string;
      try {
        targetId = decodeURIComponent(deleteProviderMatch[1]!).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed provider ID.' });
        return true;
      }
      if (!isValidManagedProviderId(targetId)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_PROVIDER',
          error: `Unsupported provider: ${targetId}`,
        });
        return true;
      }
      try {
        const deleted = await host.deleteProvider(targetId);
        sendJson(res, 200, deleted);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // POST /api/managed/oauth/start
    if (method === 'POST' && pathname === '/api/managed/oauth/start') {
      try {
        const body = await readJsonBody(req);
        const providerId = parseOAuthProvider(body);
        if (!providerId) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_OAUTH_PROVIDER',
            error: 'provider must be "codex" or "grok".',
          });
          return true;
        }
        const mode =
          body.mode === 'pkce' || body.mode === 'device' ? body.mode : undefined;
        const started = await host.startOAuth(providerId, mode);
        sendJson(res, 200, started);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // POST /api/managed/oauth/complete
    if (method === 'POST' && pathname === '/api/managed/oauth/complete') {
      try {
        const body = await readJsonBody(req);
        const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
        if (!flowId) {
          sendJson(res, 400, {
            ok: false,
            code: 'MISSING_FLOW_ID',
            error: 'flowId is required.',
          });
          return true;
        }
        const callbackUrl =
          typeof body.callbackUrl === 'string'
            ? body.callbackUrl.trim()
            : typeof body.callbackAddress === 'string'
              ? body.callbackAddress.trim()
              : typeof body.code === 'string'
                ? body.code.trim()
                : undefined;
        const providerId = parseOAuthProvider(body) ?? undefined;
        const completed = await host.completeOAuth({
          flowId,
          ...(callbackUrl ? { callbackUrl } : {}),
          ...(providerId ? { providerId } : {}),
        });
        sendJson(res, 200, completed);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // POST /api/managed/oauth/logout
    if (method === 'POST' && pathname === '/api/managed/oauth/logout') {
      try {
        const body = await readJsonBody(req);
        const providerId = parseOAuthProvider(body);
        if (!providerId) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_OAUTH_PROVIDER',
            error: 'provider must be "codex" or "grok".',
          });
          return true;
        }
        const loggedOut = await host.logoutOAuth(providerId);
        sendJson(res, 200, loggedOut);
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // GET /api/managed/sessions
    if (method === 'GET' && pathname === '/api/managed/sessions') {
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : undefined;
      sendJson(res, 200, host.listSessions(limit));
      return true;
    }

    // POST /api/managed/sessions
    if (method === 'POST' && pathname === '/api/managed/sessions') {
      try {
        const body = await readJsonBody(req);
        if (body.provider !== undefined && !isValidManagedProviderId(body.provider)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_PROVIDER',
            error: `Unsupported provider: ${String(body.provider)}`,
          });
          return true;
        }

        const hasPrompt = body.prompt !== undefined && body.prompt !== null;
        const hasAsk = body.ask !== undefined && body.ask !== null;
        if (hasPrompt && hasAsk) {
          sendJson(res, 400, {
            ok: false,
            code: 'CONFLICTING_INITIAL_ACTION',
            error: 'Cannot specify both prompt and ask in the same session creation request.',
          });
          return true;
        }

        let initialPrompt:
          | {
              text: string;
              mode: ManagedInputMode;
              images?: ManagedPromptImageInput[];
              autoRouteAsk?: boolean;
              includeStageFrame?: boolean;
              priority?: ManagedTaskPriority;
              scheduledFor?: number | null;
            }
          | undefined;

        if (hasPrompt) {
          const promptObj =
            typeof body.prompt === 'string'
              ? ({ text: body.prompt } as Record<string, unknown>)
              : typeof body.prompt === 'object' && !Array.isArray(body.prompt)
                ? (body.prompt as Record<string, unknown>)
                : null;
          if (!promptObj) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PROMPT',
              error: 'prompt must be a string or object.',
            });
            return true;
          }
          const text = typeof promptObj.text === 'string' ? promptObj.text : '';
          const images = parseImagesInput(promptObj.images);
          if (!text.trim() && !images) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_PROMPT',
              error: 'text or images is required.',
            });
            return true;
          }
          const rawMode = promptObj.mode;
          if (
            rawMode !== undefined &&
            (typeof rawMode !== 'string' || !VALID_INPUT_MODES.has(rawMode as ManagedInputMode))
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_INPUT_MODE',
              error: 'mode must be one of "auto", "prompt", "steer", "followup", or "ask".',
            });
            return true;
          }
          const priority = parsePriorityInput(promptObj.priority ?? body.priority);
          const scheduledFor = parseOptionalEpochMs(promptObj.scheduledFor ?? body.scheduledFor);
          initialPrompt = {
            text,
            mode: (rawMode as ManagedInputMode | undefined) ?? 'auto',
            ...(images ? { images } : {}),
            ...(promptObj.autoRouteAsk === true ? { autoRouteAsk: true } : {}),
            ...(typeof promptObj.includeStageFrame === 'boolean'
              ? { includeStageFrame: promptObj.includeStageFrame }
              : {}),
            ...(priority ? { priority } : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
          };
        }

        let initialAsk:
          | {
              question: string;
              images?: ManagedPromptImageInput[];
              includeStageFrame?: boolean;
            }
          | undefined;

        if (hasAsk) {
          const askObj =
            typeof body.ask === 'string'
              ? ({ text: body.ask } as Record<string, unknown>)
              : typeof body.ask === 'object' && !Array.isArray(body.ask)
                ? (body.ask as Record<string, unknown>)
                : null;
          if (!askObj) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_ASK',
              error: 'ask must be a string or object.',
            });
            return true;
          }
          const rawQuestion =
            typeof askObj.text === 'string' && askObj.text.trim()
              ? askObj.text
              : typeof askObj.question === 'string'
                ? askObj.question
                : '';
          if (!rawQuestion.trim()) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_QUESTION',
              error: 'Non-empty text or question is required for ask.',
            });
            return true;
          }
          const images = parseImagesInput(askObj.images);
          const includeStageFrame =
            typeof askObj.includeStageFrame === 'boolean' ? askObj.includeStageFrame : undefined;
          initialAsk = {
            question: rawQuestion,
            ...(images ? { images } : {}),
            ...(includeStageFrame !== undefined ? { includeStageFrame } : {}),
          };
        }

        let initialBudget: { maxSteps?: number | null; maxSpendUsd?: number | null } | undefined;
        if (body.budget !== undefined && body.budget !== null) {
          if (typeof body.budget !== 'object' || Array.isArray(body.budget)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_BUDGET',
              error: 'budget must be an object with optional maxSteps and maxSpendUsd.',
            });
            return true;
          }
          const rawBudget = body.budget as Record<string, unknown>;
          const parsedBudget: { maxSteps?: number | null; maxSpendUsd?: number | null } = {};
          if (rawBudget.maxSteps !== undefined) {
            if (rawBudget.maxSteps === null) {
              parsedBudget.maxSteps = null;
            } else if (
              typeof rawBudget.maxSteps === 'number' &&
              Number.isFinite(rawBudget.maxSteps) &&
              rawBudget.maxSteps > 0
            ) {
              parsedBudget.maxSteps = Math.floor(rawBudget.maxSteps);
            } else {
              sendJson(res, 400, {
                ok: false,
                code: 'INVALID_BUDGET',
                error: 'budget.maxSteps must be a positive integer or null.',
              });
              return true;
            }
          }
          if (rawBudget.maxSpendUsd !== undefined) {
            if (rawBudget.maxSpendUsd === null) {
              parsedBudget.maxSpendUsd = null;
            } else if (
              typeof rawBudget.maxSpendUsd === 'number' &&
              Number.isFinite(rawBudget.maxSpendUsd) &&
              rawBudget.maxSpendUsd > 0
            ) {
              parsedBudget.maxSpendUsd = rawBudget.maxSpendUsd;
            } else {
              sendJson(res, 400, {
                ok: false,
                code: 'INVALID_BUDGET',
                error: 'budget.maxSpendUsd must be a positive number or null.',
              });
              return true;
            }
          }
          initialBudget = parsedBudget;
        }

        const session = host.createSession({
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
          ...(isValidManagedProviderId(body.provider) ? { provider: body.provider } : {}),
          ...(typeof body.model === 'string' ? { model: body.model } : {}),
          ...(initialBudget ? { budget: initialBudget } : {}),
        });

        if (initialPrompt) {
          const submitted = await host.submitInput(session.id, initialPrompt.text, {
            mode: initialPrompt.mode,
            ...(initialPrompt.images ? { images: initialPrompt.images } : {}),
            ...(initialPrompt.autoRouteAsk ? { autoRouteAsk: true } : {}),
            ...(initialPrompt.includeStageFrame !== undefined
              ? { includeStageFrame: initialPrompt.includeStageFrame }
              : {}),
            ...(initialPrompt.priority ? { priority: initialPrompt.priority } : {}),
            ...(initialPrompt.scheduledFor !== undefined
              ? { scheduledFor: initialPrompt.scheduledFor }
              : {}),
          });
          sendJson(res, 201, { ok: true, ...submitted });
          return true;
        }

        if (initialAsk) {
          const asked = await host.askSession(session.id, initialAsk.question, {
            ...(initialAsk.images ? { images: initialAsk.images } : {}),
            ...(initialAsk.includeStageFrame !== undefined
              ? { includeStageFrame: initialAsk.includeStageFrame }
              : {}),
          });
          sendJson(res, 201, { ...asked, ok: true });
          return true;
        }

        sendJson(res, 201, { ok: true, session });
      } catch (err) {
        sendErrorFromException(sendJson, res, err);
      }
      return true;
    }

    // GET / POST /api/managed/queue
    if (pathname === '/api/managed/queue') {
      if (method === 'GET') {
        sendJson(res, 200, host.getQueueSnapshot());
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const prompt =
            typeof body.prompt === 'string'
              ? body.prompt
              : typeof body.text === 'string'
                ? body.text
                : '';
          if (!prompt.trim()) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_PROMPT',
              error: 'Non-empty prompt is required.',
            });
            return true;
          }
          if (body.priority !== undefined && !parsePriorityInput(body.priority)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PRIORITY',
              error: 'priority must be one of URGENT, HIGH, MEDIUM, or LOW.',
            });
            return true;
          }
          const scheduledFor = parseOptionalEpochMs(body.scheduledFor);
          if (body.scheduledFor !== undefined && scheduledFor === undefined) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_SCHEDULED_FOR',
              error: 'scheduledFor must be a valid epoch timestamp or ISO date string.',
            });
            return true;
          }
          const task = host.enqueueTask({
            prompt,
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
            ...(parsePriorityInput(body.priority)
              ? { priority: parsePriorityInput(body.priority) }
              : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
            ...(body.status === 'paused' ? { status: 'paused' } : {}),
          });
          sendJson(res, 201, { ok: true, task });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // /api/managed/queue/:id(/(pause|resume|cancel))?
    const queueMatch = pathname.match(
      /^\/api\/managed\/queue\/([^/]+)(?:\/(pause|resume|cancel))?$/,
    );
    if (queueMatch) {
      let taskId: string;
      try {
        taskId = decodeURIComponent(queueMatch[1]!);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed task ID' });
        return true;
      }
      const subAction = queueMatch[2];

      if (subAction && method === 'POST') {
        try {
          const nextStatus: ManagedQueuedTaskStatus =
            subAction === 'pause' ? 'paused' : subAction === 'resume' ? 'queued' : 'cancelled';
          const updated = await host.updateQueuedTask(taskId, { status: nextStatus });
          if (!updated) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Queued task not found: ${taskId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, task: updated });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (!subAction && method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          if (body.priority !== undefined && !parsePriorityInput(body.priority)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PRIORITY',
              error: 'priority must be one of URGENT, HIGH, MEDIUM, or LOW.',
            });
            return true;
          }
          const scheduledFor = parseOptionalEpochMs(body.scheduledFor);
          if (body.scheduledFor !== undefined && scheduledFor === undefined) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_SCHEDULED_FOR',
              error: 'scheduledFor must be a valid epoch timestamp or ISO date string.',
            });
            return true;
          }
          const rawStatus = body.status;
          const allowedPatchStatuses = new Set<ManagedQueuedTaskStatus>([
            'queued',
            'paused',
            'cancelled',
          ]);
          if (
            rawStatus !== undefined &&
            (typeof rawStatus !== 'string' ||
              !allowedPatchStatuses.has(rawStatus as ManagedQueuedTaskStatus))
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_STATUS',
              error: 'status must be one of "queued", "paused", or "cancelled".',
            });
            return true;
          }
          const updated = await host.updateQueuedTask(taskId, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
            ...(parsePriorityInput(body.priority)
              ? { priority: parsePriorityInput(body.priority) }
              : {}),
            ...(rawStatus !== undefined ? { status: rawStatus as ManagedQueuedTaskStatus } : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
          });
          if (!updated) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Queued task not found: ${taskId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, task: updated });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (!subAction && method === 'DELETE') {
        try {
          const deleted = host.deleteQueuedTask(taskId);
          if (!deleted) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Queued task not found: ${taskId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, deleted: true, id: taskId });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // GET / POST /api/managed/schedules
    if (pathname === '/api/managed/schedules') {
      if (method === 'GET') {
        sendJson(res, 200, host.listSchedules());
        return true;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const prompt =
            typeof body.prompt === 'string'
              ? body.prompt
              : typeof body.text === 'string'
                ? body.text
                : '';
          if (!prompt.trim()) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_PROMPT',
              error: 'Non-empty prompt is required.',
            });
            return true;
          }
          if (body.priority !== undefined && !parsePriorityInput(body.priority)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PRIORITY',
              error: 'priority must be one of URGENT, HIGH, MEDIUM, or LOW.',
            });
            return true;
          }
          const rawType = body.scheduleType;
          const scheduleType: ManagedTaskScheduleType =
            rawType === 'cron' || (!rawType && typeof body.cronExpression === 'string')
              ? 'cron'
              : 'once';
          const scheduledFor = parseOptionalEpochMs(body.scheduledFor);
          if (body.scheduledFor !== undefined && scheduledFor === undefined) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_SCHEDULED_FOR',
              error: 'scheduledFor must be a valid epoch timestamp or ISO date string.',
            });
            return true;
          }
          const misfirePolicy: ManagedScheduleMisfirePolicy | undefined =
            body.misfirePolicy === 'skip'
              ? 'skip'
              : body.misfirePolicy === 'coalesce'
                ? 'coalesce'
                : undefined;
          const schedule = host.createSchedule({
            prompt,
            scheduleType,
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
            ...(parsePriorityInput(body.priority)
              ? { priority: parsePriorityInput(body.priority) }
              : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
            ...(typeof body.cronExpression === 'string'
              ? { cronExpression: body.cronExpression }
              : {}),
            ...(typeof body.timezone === 'string' ? { timezone: body.timezone } : {}),
            ...(misfirePolicy ? { misfirePolicy } : {}),
            ...(body.status === 'paused' ? { status: 'paused' } : {}),
          });
          sendJson(res, 201, { ok: true, schedule });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // /api/managed/schedules/:id(/(pause|resume|cancel))?
    const scheduleMatch = pathname.match(
      /^\/api\/managed\/schedules\/([^/]+)(?:\/(pause|resume|cancel))?$/,
    );
    if (scheduleMatch) {
      let scheduleId: string;
      try {
        scheduleId = decodeURIComponent(scheduleMatch[1]!);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed schedule ID' });
        return true;
      }
      const subAction = scheduleMatch[2];

      if (subAction && method === 'POST') {
        try {
          const nextStatus: ManagedTaskScheduleStatus =
            subAction === 'pause' ? 'paused' : subAction === 'resume' ? 'active' : 'cancelled';
          const updated = host.updateSchedule(scheduleId, { status: nextStatus });
          if (!updated) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Schedule not found: ${scheduleId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, schedule: updated });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (!subAction && method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          if (body.priority !== undefined && !parsePriorityInput(body.priority)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PRIORITY',
              error: 'priority must be one of URGENT, HIGH, MEDIUM, or LOW.',
            });
            return true;
          }
          const scheduledFor = parseOptionalEpochMs(body.scheduledFor);
          if (body.scheduledFor !== undefined && scheduledFor === undefined) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_SCHEDULED_FOR',
              error: 'scheduledFor must be a valid epoch timestamp or ISO date string.',
            });
            return true;
          }
          const allowedScheduleStatuses = new Set<ManagedTaskScheduleStatus>([
            'active',
            'paused',
            'cancelled',
          ]);
          if (
            body.status !== undefined &&
            (typeof body.status !== 'string' ||
              !allowedScheduleStatuses.has(body.status as ManagedTaskScheduleStatus))
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_STATUS',
              error: 'status must be one of "active", "paused", or "cancelled".',
            });
            return true;
          }
          const updated = host.updateSchedule(scheduleId, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
            ...(parsePriorityInput(body.priority)
              ? { priority: parsePriorityInput(body.priority) }
              : {}),
            ...(body.scheduleType === 'once' || body.scheduleType === 'cron'
              ? { scheduleType: body.scheduleType }
              : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
            ...(body.cronExpression === null || typeof body.cronExpression === 'string'
              ? { cronExpression: body.cronExpression }
              : {}),
            ...(typeof body.timezone === 'string' ? { timezone: body.timezone } : {}),
            ...(body.misfirePolicy === 'coalesce' || body.misfirePolicy === 'skip'
              ? { misfirePolicy: body.misfirePolicy }
              : {}),
            ...(body.status !== undefined
              ? { status: body.status as ManagedTaskScheduleStatus }
              : {}),
          });
          if (!updated) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Schedule not found: ${scheduleId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, schedule: updated });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (!subAction && method === 'DELETE') {
        try {
          const deleted = host.deleteSchedule(scheduleId);
          if (!deleted) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Schedule not found: ${scheduleId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, deleted: true, id: scheduleId });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    // GET /api/managed/events (SSE stream ?sessionId=...&afterSeq=...)
    if (method === 'GET' && pathname === '/api/managed/events') {
      const filterSessionId = url.searchParams.get('sessionId')?.trim() || undefined;
      const rawAfterSeq =
        url.searchParams.get('afterSeq') ??
        (typeof req.headers['last-event-id'] === 'string'
          ? req.headers['last-event-id']
          : null);
      const parsedAfterSeq = rawAfterSeq !== null ? Number(rawAfterSeq) : NaN;
      const afterSeq =
        Number.isFinite(parsedAfterSeq) && parsedAfterSeq >= 0
          ? Math.floor(parsedAfterSeq)
          : null;
      const namedEvents = url.searchParams.get('namedEvents') === '1';

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      // 2 KB comment prelude forces WebKit / WKWebView / HTTP proxies out of initial response buffering
      res.write(`: connected ${' '.repeat(2048)}\n\n`);

      let closed = false;
      let replaying = afterSeq !== null;
      let lastSentSeq = afterSeq ?? -1;
      const bufferedDuringReplay: Array<{
        ev: ManagedSessionEvent;
        getFrame: SharedSseFrameGetter;
      }> = [];

      const writeEventFrame = (ev: ManagedSessionEvent, getFrame?: SharedSseFrameGetter) => {
        if (closed || res.writableEnded || res.destroyed) return;
        if (filterSessionId && ev.sessionId !== filterSessionId) return;
        if (ev.seq <= lastSentSeq) return;
        lastSentSeq = ev.seq;
        const frame = getFrame
          ? getFrame(namedEvents)
          : createSharedSseFrameGetter(ev)(namedEvents);
        res.write(frame);
      };

      const unsubscribe = subscribeSharedEvents((ev, getFrame) => {
        if (closed) return;
        if (replaying) {
          bufferedDuringReplay.push({ ev, getFrame });
          return;
        }
        writeEventFrame(ev, getFrame);
      });

      if (afterSeq !== null) {
        const missed = host.listEventsAfter(afterSeq, filterSessionId);
        for (const ev of missed) {
          writeEventFrame(ev);
        }
        replaying = false;
        for (const item of bufferedDuringReplay) {
          writeEventFrame(item.ev, item.getFrame);
        }
        bufferedDuringReplay.length = 0;
      }

      const heartbeatTimer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        res.write(': ping\n\n');
      }, heartbeatMs);
      heartbeatTimer.unref?.();

      const cleanup = (endResponse = false) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeatTimer);
        unsubscribe();
        activeSseCleanups.delete(closeFromServer);
        req.off('close', onDisconnect);
        req.off('aborted', onDisconnect);
        res.off('close', onDisconnect);
        if (endResponse && !res.writableEnded && !res.destroyed) {
          res.end();
        }
      };
      const onDisconnect = () => cleanup(false);
      const closeFromServer = () => cleanup(true);

      activeSseCleanups.add(closeFromServer);
      req.once('close', onDisconnect);
      req.once('aborted', onDisconnect);
      res.once('close', onDisconnect);
      return true;
    }

    // Session step screenshot media route: GET /api/managed/sessions/:id/screenshots/:filename
    const screenshotMatch = pathname.match(
      /^\/api\/managed\/sessions\/([^/]+)\/screenshots\/([^/]+)$/,
    );
    if (screenshotMatch) {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return true;
      }
      let sessionId: string;
      let filename: string;
      try {
        sessionId = decodeURIComponent(screenshotMatch[1]!);
        filename = decodeURIComponent(screenshotMatch[2]!);
      } catch {
        sendJson(res, 400, { ok: false, code: 'INVALID_PATH', error: 'Malformed screenshot path' });
        return true;
      }
      if (!isValidScreenshotSessionId(sessionId) || !isValidScreenshotFilename(filename)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SCREENSHOT_REF',
          error: 'Invalid session ID or screenshot filename',
        });
        return true;
      }
      const media = host.readStepScreenshot(sessionId, filename);
      if (!media) {
        sendJson(res, 404, {
          ok: false,
          code: 'NOT_FOUND',
          error: 'Step screenshot not found',
        });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': media.mimeType,
        'Content-Length': String(media.bytes),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(media.data);
      return true;
    }

    // Session item & sub-resource routes: /api/managed/sessions/:id(/...)
    const sessionMatch = pathname.match(
      /^\/api\/managed\/sessions\/([^/]+)(?:\/(prompt|steer|ask|cancel|answer))?$/,
    );
    if (sessionMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(sessionMatch[1]!);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed session ID' });
        return true;
      }
      const subAction = sessionMatch[2];

      if (!subAction) {
        if (method === 'GET') {
          const detail = host.getSession(sessionId);
          if (!detail) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Managed session not found: ${sessionId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, session: detail });
          return true;
        }

        if (method === 'PATCH') {
          try {
            const body = await readJsonBody(req);
            const hasTitle = body.title !== undefined;
            const hasBudget = body.budget !== undefined;
            if (!hasTitle && !hasBudget) {
              sendJson(res, 400, {
                ok: false,
                code: 'INVALID_TITLE',
                error: 'Non-empty title or budget is required.',
              });
              return true;
            }

            let updated: ReturnType<typeof host.renameSession> = null;

            if (hasTitle) {
              const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
              if (!rawTitle) {
                sendJson(res, 400, {
                  ok: false,
                  code: 'INVALID_TITLE',
                  error: 'Non-empty title is required.',
                });
                return true;
              }
              updated = host.renameSession(sessionId, rawTitle);
              if (!updated) {
                sendJson(res, 404, {
                  ok: false,
                  code: 'NOT_FOUND',
                  error: `Managed session not found: ${sessionId}`,
                });
                return true;
              }
            }

            if (hasBudget) {
              if (body.budget === null) {
                updated = host.updateSessionBudget(sessionId, null);
              } else if (typeof body.budget === 'object' && !Array.isArray(body.budget)) {
                const rawBudget = body.budget as Record<string, unknown>;
                const parsedBudget: { maxSteps?: number | null; maxSpendUsd?: number | null } = {};
                if (rawBudget.maxSteps !== undefined) {
                  if (rawBudget.maxSteps === null) {
                    parsedBudget.maxSteps = null;
                  } else if (
                    typeof rawBudget.maxSteps === 'number' &&
                    Number.isFinite(rawBudget.maxSteps) &&
                    rawBudget.maxSteps > 0
                  ) {
                    parsedBudget.maxSteps = Math.floor(rawBudget.maxSteps);
                  } else {
                    sendJson(res, 400, {
                      ok: false,
                      code: 'INVALID_BUDGET',
                      error: 'budget.maxSteps must be a positive integer or null.',
                    });
                    return true;
                  }
                }
                if (rawBudget.maxSpendUsd !== undefined) {
                  if (rawBudget.maxSpendUsd === null) {
                    parsedBudget.maxSpendUsd = null;
                  } else if (
                    typeof rawBudget.maxSpendUsd === 'number' &&
                    Number.isFinite(rawBudget.maxSpendUsd) &&
                    rawBudget.maxSpendUsd > 0
                  ) {
                    parsedBudget.maxSpendUsd = rawBudget.maxSpendUsd;
                  } else {
                    sendJson(res, 400, {
                      ok: false,
                      code: 'INVALID_BUDGET',
                      error: 'budget.maxSpendUsd must be a positive number or null.',
                    });
                    return true;
                  }
                }
                updated = host.updateSessionBudget(sessionId, parsedBudget);
              } else {
                sendJson(res, 400, {
                  ok: false,
                  code: 'INVALID_BUDGET',
                  error: 'budget must be an object or null.',
                });
                return true;
              }

              if (!updated) {
                sendJson(res, 404, {
                  ok: false,
                  code: 'NOT_FOUND',
                  error: `Managed session not found: ${sessionId}`,
                });
                return true;
              }
            }

            sendJson(res, 200, { ok: true, session: updated });
          } catch (err) {
            sendErrorFromException(sendJson, res, err);
          }
          return true;
        }

        if (method === 'DELETE') {
          const deleted = await host.deleteSession(sessionId);
          if (!deleted) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Managed session not found: ${sessionId}`,
            });
            return true;
          }
          sendJson(res, 200, { ok: true, deleted: true, id: sessionId });
          return true;
        }
      }

      if (subAction === 'ask' && method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const rawQuestion =
            typeof body.text === 'string' && body.text.trim()
              ? body.text
              : typeof body.question === 'string'
                ? body.question
                : '';
          if (!rawQuestion.trim()) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_QUESTION',
              error: 'Non-empty text or question is required for ask.',
            });
            return true;
          }
          const images = parseImagesInput(body.images);
          const includeStageFrame =
            typeof body.includeStageFrame === 'boolean' ? body.includeStageFrame : undefined;
          const asked = await host.askSession(sessionId, rawQuestion, {
            ...(images ? { images } : {}),
            ...(includeStageFrame !== undefined ? { includeStageFrame } : {}),
          });
          sendJson(res, 200, asked);
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (subAction === 'prompt' && method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text : '';
          const images = parseImagesInput(body.images);
          if (!text.trim() && !images) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_PROMPT',
              error: 'text or images is required.',
            });
            return true;
          }
          const rawMode = body.mode;
          if (
            rawMode !== undefined &&
            (typeof rawMode !== 'string' || !VALID_INPUT_MODES.has(rawMode as ManagedInputMode))
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_INPUT_MODE',
              error: 'mode must be one of "auto", "prompt", "steer", "followup", or "ask".',
            });
            return true;
          }
          if (body.priority !== undefined && !parsePriorityInput(body.priority)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_PRIORITY',
              error: 'priority must be one of URGENT, HIGH, MEDIUM, or LOW.',
            });
            return true;
          }
          const scheduledFor = parseOptionalEpochMs(body.scheduledFor);
          if (body.scheduledFor !== undefined && scheduledFor === undefined) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_SCHEDULED_FOR',
              error: 'scheduledFor must be a valid epoch timestamp or ISO date string.',
            });
            return true;
          }
          const submitted = await host.submitInput(sessionId, text, {
            mode: (rawMode as ManagedInputMode | undefined) ?? 'auto',
            ...(images ? { images } : {}),
            ...(body.autoRouteAsk === true ? { autoRouteAsk: true } : {}),
            ...(typeof body.includeStageFrame === 'boolean'
              ? { includeStageFrame: body.includeStageFrame }
              : {}),
            ...(parsePriorityInput(body.priority)
              ? { priority: parsePriorityInput(body.priority) }
              : {}),
            ...(scheduledFor !== undefined ? { scheduledFor } : {}),
          });
          sendJson(res, 200, { ok: true, ...submitted });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (subAction === 'steer' && method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text.trim()) {
            sendJson(res, 400, {
              ok: false,
              code: 'EMPTY_STEER',
              error: 'Non-empty text is required for steer.',
            });
            return true;
          }
          const steered = await host.steerSession(sessionId, text);
          sendJson(res, 200, { ok: true, ...steered });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }

      if (subAction === 'cancel' && method === 'POST') {
        const cancelled = await host.cancelSession(sessionId);
        if (!cancelled) {
          sendJson(res, 404, {
            ok: false,
            code: 'NOT_FOUND',
            error: `Managed session not found: ${sessionId}`,
          });
          return true;
        }
        sendJson(res, 200, { ok: true, cancelled: true, session: cancelled });
        return true;
      }

      if (subAction === 'answer' && method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
          if (!requestId) {
            sendJson(res, 400, {
              ok: false,
              code: 'MISSING_REQUEST_ID',
              error: 'requestId is required.',
            });
            return true;
          }
          const action: 'answered' | 'declined' =
            body.action === 'declined' ? 'declined' : 'answered';
          const answers = parseAnswersRecord(body.answers);
          const outcome = await host.answerQuestion(sessionId, {
            requestId,
            action,
            answers,
          });
          if (!outcome.session) {
            sendJson(res, 404, {
              ok: false,
              code: 'NOT_FOUND',
              error: `Managed session not found: ${sessionId}`,
            });
            return true;
          }
          if (!outcome.resolved) {
            sendJson(res, 409, {
              ok: false,
              code: 'NO_PENDING_QUESTION',
              error: `No matching pending question "${requestId}" on session ${sessionId}.`,
            });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            resolved: true,
            session: outcome.session,
          });
        } catch (err) {
          sendErrorFromException(sendJson, res, err);
        }
        return true;
      }
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      error: `Unknown managed agent endpoint: ${method} ${pathname}`,
    });
    return true;
  }

  function close(): void {
    for (const closeClient of [...activeSseCleanups]) {
      closeClient();
    }
    activeSseCleanups.clear();
    sseSubscribers.clear();
    if (unsubscribeSharedEvents !== null) {
      const unsub = unsubscribeSharedEvents;
      unsubscribeSharedEvents = null;
      unsub();
    }
  }

  return {
    handleRequest,
    activeSseClientCount: () => activeSseCleanups.size,
    close,
  };
}

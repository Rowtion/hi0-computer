import type { FxAgentHostTool, FxToolContext, FxToolResult } from '@hi0/managed-agent';
import { tokenizeForBm25 } from './connectors/connector-broker.js';
import { redactSecretText } from './redaction.js';

export const DEFERRED_HOST_TOOL_NAMES = [
  'hi0_system_settings',
  'desktop_customize',
  'orb_appearance',
  'notes_and_todos',
  'recall_history',
  'remember_preference',
  'synthesize_intelligent_ui',
] as const;

const DEFERRED_HOST_TOOL_NAME_SET = new Set<string>(DEFERRED_HOST_TOOL_NAMES);

export function isDeferredHostToolName(name: string): boolean {
  return DEFERRED_HOST_TOOL_NAME_SET.has(name);
}

interface DeferredToolMetadata {
  readonly category: string;
  readonly keywords: readonly string[];
}

const BUILTIN_DEFERRED_TOOL_METADATA: Readonly<Record<string, DeferredToolMetadata>> = {
  hi0_system_settings: {
    category: 'settings',
    keywords: [
      'settings',
      'system',
      'preferences',
      'theme',
      'dark',
      'light',
      'wallpaper',
      'subtitles',
      'voice',
      'language',
      'orb',
      'preset',
      '设置',
      '主题',
      '壁纸',
      '字幕',
      '语音',
      '语言',
    ],
  },
  desktop_customize: {
    category: 'desktop',
    keywords: [
      'desktop',
      'widget',
      'widgets',
      'pin',
      'customize',
      'layout',
      'card',
      'dock',
      '桌面',
      '小组件',
      '挂件',
      '卡片',
    ],
  },
  orb_appearance: {
    category: 'orb',
    keywords: [
      'orb',
      'spirit',
      'appearance',
      'avatar',
      'silhouette',
      'eye',
      'color',
      'aura',
      'mist',
      '光球',
      '外观',
      '样式',
      '颜色',
    ],
  },
  notes_and_todos: {
    category: 'notes',
    keywords: [
      'notes',
      'note',
      'todo',
      'todos',
      'task',
      'checklist',
      'memo',
      '笔记',
      '待办',
      '备忘',
    ],
  },
  recall_history: {
    category: 'history',
    keywords: [
      'history',
      'recall',
      'past',
      'previous',
      'conversation',
      'session',
      'memory',
      'search',
      '历史',
      '回忆',
      '记录',
    ],
  },
  remember_preference: {
    category: 'preference',
    keywords: [
      'preference',
      'preferences',
      'remember',
      'forget',
      'profile',
      'fact',
      'memory',
      'user',
      '偏好',
      '记住',
      '忘记',
    ],
  },
  synthesize_intelligent_ui: {
    category: 'intelligent_ui',
    keywords: [
      'intelligent',
      'ui',
      'synthesize',
      'card',
      'dashboard',
      'mini-app',
      'canvas',
      'spatial',
      'hi0-ui',
      'widget',
      '智能界面',
      '卡片',
      '仪表盘',
      '画布',
    ],
  },
};

const HOST_STEM_ALIASES: Readonly<Record<string, string>> = {
  settings: 'setting',
  preferences: 'preference',
  widgets: 'widget',
  notes: 'note',
  todos: 'todo',
  tasks: 'task',
  cards: 'card',
  themes: 'theme',
  subtitles: 'subtitle',
  wallpapers: 'wallpaper',
  colors: 'color',
  memories: 'memory',
  conversations: 'conversation',
  sessions: 'session',
  dashboards: 'dashboard',
  customizing: 'customize',
  customized: 'customize',
  customization: 'customize',
  synthesizing: 'synthesize',
  synthesis: 'synthesize',
  recalling: 'recall',
  remembering: 'remember',
  forgetting: 'forget',
};

const BM25_K1 = 1.5;
const BM25_B = 0.75;

function tokenizeHostQuery(raw: string): string[] {
  return tokenizeForBm25(raw).map((tok) => HOST_STEM_ALIASES[tok] ?? tok);
}

export interface DeferredHostToolSearchHit {
  name: string;
  category: string;
  description: string;
  writes: boolean;
  idempotent: boolean;
  score: number;
  inputSchema: Record<string, unknown>;
}

export type HostToolControlGate = () => { allowed: true } | { allowed: false; message: string };

interface RegisteredDeferredTool {
  tool: FxAgentHostTool;
  category: string;
  keywords: readonly string[];
}

interface IndexedDeferredDoc {
  entry: RegisteredDeferredTool;
  tf: Map<string, number>;
  length: number;
}

/**
 * Local zero-cost Okapi BM25 registry for deferred Managed Agent host tools.
 * Keeps niche desktop, settings, memory, and UI synthesis schemas out of every
 * inference step while preserving deterministic local discovery and host guards.
 */
export class DeferredHostToolRegistry {
  private readonly tools = new Map<string, RegisteredDeferredTool>();
  private bm25Cache: {
    docs: IndexedDeferredDoc[];
    df: Map<string, number>;
    avgDocLen: number;
  } | null = null;

  registerTool(tool: FxAgentHostTool, meta?: Partial<DeferredToolMetadata>): void {
    const builtin = BUILTIN_DEFERRED_TOOL_METADATA[tool.name];
    const category = meta?.category ?? builtin?.category ?? 'host';
    const keywords = meta?.keywords ?? builtin?.keywords ?? [];
    this.tools.set(tool.name, { tool, category, keywords });
    this.bm25Cache = null;
  }

  registerTools(list: readonly FxAgentHostTool[]): void {
    for (const tool of list) {
      this.registerTool(tool);
    }
  }

  getTool(name: string): FxAgentHostTool | undefined {
    return this.tools.get(name)?.tool;
  }

  listRegisteredTools(): FxAgentHostTool[] {
    return Array.from(this.tools.values(), (entry) => entry.tool);
  }

  private ensureBm25Index(): {
    docs: IndexedDeferredDoc[];
    df: Map<string, number>;
    avgDocLen: number;
  } {
    if (this.bm25Cache) return this.bm25Cache;
    const docs: IndexedDeferredDoc[] = [];
    const df = new Map<string, number>();
    let totalLen = 0;

    for (const entry of this.tools.values()) {
      const { tool, category, keywords } = entry;
      const weightedTokens: string[] = [];
      const nameTokens = tokenizeHostQuery(`${tool.name} ${category}`);
      const kwTokens = tokenizeHostQuery(keywords.join(' '));
      const rawProps =
        tool.inputSchema &&
        typeof tool.inputSchema === 'object' &&
        !Array.isArray(tool.inputSchema) &&
        tool.inputSchema.properties &&
        typeof tool.inputSchema.properties === 'object' &&
        !Array.isArray(tool.inputSchema.properties)
          ? (tool.inputSchema.properties as Record<string, Record<string, unknown>>)
          : {};
      const schemaText = Object.entries(rawProps)
        .map(
          ([propName, spec]) =>
            `${propName} ${spec && typeof spec.description === 'string' ? spec.description : ''}`,
        )
        .join(' ');
      const bodyTokens = tokenizeHostQuery(`${tool.description} ${schemaText}`);

      // Field boosting: 3x name/category, 2x keywords, 1x description/schema
      for (let i = 0; i < 3; i += 1) weightedTokens.push(...nameTokens);
      for (let i = 0; i < 2; i += 1) weightedTokens.push(...kwTokens);
      weightedTokens.push(...bodyTokens);

      const tf = new Map<string, number>();
      for (const tok of weightedTokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        df.set(uniqueTok, (df.get(uniqueTok) ?? 0) + 1);
      }
      const docLen = Math.max(1, weightedTokens.length);
      totalLen += docLen;
      docs.push({ entry, tf, length: docLen });
    }

    const avgDocLen = docs.length > 0 ? totalLen / docs.length : 1;
    this.bm25Cache = { docs, df, avgDocLen };
    return this.bm25Cache;
  }

  searchTools(query: string, limit?: number): DeferredHostToolSearchHit[] {
    const trimmed = query.trim();
    const { docs, df, avgDocLen } = this.ensureBm25Index();
    const totalDocs = docs.length;
    if (totalDocs === 0) return [];

    const defaultLimit = !trimmed || trimmed === '*' ? totalDocs : 5;
    const clampedLimit = Math.max(1, Math.min(20, Math.floor(limit ?? defaultLimit)));

    if (!trimmed || trimmed === '*') {
      return docs.slice(0, clampedLimit).map(({ entry }) => ({
        name: entry.tool.name,
        category: entry.category,
        description: entry.tool.description,
        writes: Boolean(entry.tool.writes),
        idempotent: Boolean(entry.tool.idempotent),
        score: 1,
        inputSchema: entry.tool.inputSchema as Record<string, unknown>,
      }));
    }

    const queryTokens = Array.from(new Set(tokenizeHostQuery(trimmed)));
    if (queryTokens.length === 0) return [];

    const lowerQuery = trimmed.toLowerCase();
    const scored: Array<{ entry: RegisteredDeferredTool; score: number }> = [];
    for (const doc of docs) {
      let score = 0;
      for (const qTok of queryTokens) {
        const termFreq = doc.tf.get(qTok) ?? 0;
        if (termFreq <= 0) continue;
        const docFreq = df.get(qTok) ?? 0;
        const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
        const normDenom =
          termFreq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgDocLen));
        score += idf * ((termFreq * (BM25_K1 + 1)) / normDenom);
      }
      if (doc.entry.tool.name.includes(lowerQuery)) {
        score += 2.5;
      }
      if (score > 0) {
        scored.push({ entry: doc.entry, score: Number(score.toFixed(4)) });
      }
    }

    scored.sort((a, b) =>
      b.score !== a.score
        ? b.score - a.score
        : a.entry.tool.name.localeCompare(b.entry.tool.name),
    );

    return scored.slice(0, clampedLimit).map(({ entry, score }) => ({
      name: entry.tool.name,
      category: entry.category,
      description: entry.tool.description,
      writes: Boolean(entry.tool.writes),
      idempotent: Boolean(entry.tool.idempotent),
      score,
      inputSchema: entry.tool.inputSchema as Record<string, unknown>,
    }));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    context: FxToolContext,
    options?: { checkControlGate?: HostToolControlGate },
  ): Promise<unknown> {
    const cleanName = toolName.trim();
    const registered = this.tools.get(cleanName);
    if (!registered) {
      const result: FxToolResult = {
        type: 'libfx.tool-result',
        text: JSON.stringify({
          ok: false,
          code: 'UNKNOWN_HOST_TOOL',
          tool: cleanName,
          error: `Unknown deferred host tool "${cleanName}". Call host_search_tools first to discover valid tool names.`,
        }),
        images: [],
        isError: true,
      };
      return result;
    }

    const { tool } = registered;
    if (tool.writes && options?.checkControlGate) {
      const gate = options.checkControlGate();
      if (!gate.allowed) {
        const blocked: FxToolResult = {
          type: 'libfx.tool-result',
          text: `[HUMAN_IN_CONTROL] ${gate.message}`,
          images: [],
          isError: true,
        };
        return blocked;
      }
    }

    try {
      return await tool.execute(args, context);
    } catch (err) {
      const message = redactSecretText(err instanceof Error ? err.message : String(err));
      const failed: FxToolResult = {
        type: 'libfx.tool-result',
        text: JSON.stringify({
          ok: false,
          code: 'HOST_TOOL_ERROR',
          tool: tool.name,
          error: message || 'Deferred host tool execution failed.',
        }),
        images: [],
        isError: true,
      };
      return failed;
    }
  }
}

/**
 * Builds the compact, static deferred host meta-tool pair (`host_search_tools` &
 * `host_call_tool`) so niche host tool schemas are loaded on demand without
 * changing the top-level tool signature across turns.
 */
export function createDeferredHostAgentTools(
  registry: DeferredHostToolRegistry,
  options?: { checkControlGate?: HostToolControlGate },
): FxAgentHostTool[] {
  const searchTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'host_search_tools',
    description:
      'Search deferred Hi0 host tools (settings, desktop widgets, orb appearance, notes/todos, history recall, user preferences, intelligent UI cards) by keywords to load exact input schemas before host_call_tool.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords or "*" to list all.',
        },
        limit: {
          type: 'number',
          description: 'Max results (default 5).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    idempotent: true,
    writes: false,
    execute: async (rawInput) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const query = typeof input.query === 'string' ? input.query : '*';
      const limit = typeof input.limit === 'number' ? input.limit : undefined;
      const hits = registry.searchTools(query, limit);
      return JSON.stringify({
        ok: true,
        tools: hits,
      });
    },
  };

  const callTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'host_call_tool',
    description: 'Invoke a deferred Hi0 host tool discovered via host_search_tools.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Exact tool name from host_search_tools.',
        },
        args: {
          type: 'object',
          description: 'Arguments matching tool inputSchema.',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    idempotent: false,
    writes: true,
    execute: async (rawInput, context) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const tool = typeof input.tool === 'string' ? input.tool : '';
      const args =
        input.args && typeof input.args === 'object' && !Array.isArray(input.args)
          ? (input.args as Record<string, unknown>)
          : {};
      return registry.callTool(tool, args, context, options);
    },
  };

  return [searchTool, callTool];
}

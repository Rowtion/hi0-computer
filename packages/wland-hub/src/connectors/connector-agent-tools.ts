import type { FxAgentHostTool } from '@hi0/managed-agent';
import { redactSecretText } from '../redaction.js';
import type { ConnectorBroker, ConnectorCallOutcome } from './connector-broker.js';

/**
 * Builds the 3 NOCA-style lazy connector tools (`connector_search_tools`, `connector_read`,
 * and `connector_call`) for `ManagedAgentHost` so full schemas are only loaded into context
 * on demand and read-only actions can execute in parallel without replay-ledger overhead.
 */
export function createConnectorAgentTools(broker: ConnectorBroker): FxAgentHostTool[] {
  const searchTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'connector_search_tools',
    description:
      'Search local Agent-Identity Connectors (GitHub <slug>[bot], Slack @Hi0, Telegram Bot) using zero-cost local BM25 lexical ranking to load exact tool schemas. Each result includes a hostTool hint: use connector_read for read-only actions (hostTool="connector_read", runs in parallel) and connector_call for mutating or approval-gated actions (hostTool="connector_call").',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Keywords describing the external action (e.g. "list github pull requests", "comment issue", "reply slack thread", or "*" to list all).',
        },
        limit: {
          type: 'number',
          description: 'Maximum matching tools to return (1-20, default 6).',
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
      const limit = typeof input.limit === 'number' ? input.limit : 6;
      const hits = broker.searchConnectorTools(query, limit);
      return JSON.stringify({
        ok: true,
        summary: broker.getCompactConnectorSummary(),
        tools: hits,
      });
    },
  };

  const readTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'connector_read',
    description:
      'Execute a read-only, idempotent Agent-Identity Connector action discovered via connector_search_tools (hostTool="connector_read") on the host in parallel with zero secrets entering the container. Mutating or approval-gated actions are rejected and must use connector_call.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description:
            'Exact read-only connector tool name returned by connector_search_tools (hostTool="connector_read").',
        },
        args: {
          type: 'object',
          description: 'Arguments matching the discovered tool inputSchema.',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    idempotent: true,
    writes: false,
    execute: async (rawInput, context) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const tool = typeof input.tool === 'string' ? input.tool.trim() : '';
      const args =
        input.args && typeof input.args === 'object' && !Array.isArray(input.args)
          ? (input.args as Record<string, unknown>)
          : {};

      const toolDef = broker.getToolDefinition(tool);
      if (!toolDef) {
        const outcome: ConnectorCallOutcome = {
          ok: false,
          status: 'error',
          code: 'UNKNOWN_CONNECTOR_TOOL',
          tool,
          error: `Unknown connector tool "${tool}". Call connector_search_tools first to discover valid tool names.`,
          statusCode: 404,
        };
        return {
          type: 'libfx.tool-result',
          text: redactSecretText(JSON.stringify(outcome)),
          images: [],
          isError: true,
        };
      }

      const requiresApproval = broker.doesToolRequireApproval(toolDef, args, {
        sessionId: context.sessionId,
      });
      if (toolDef.writes !== false || toolDef.idempotent !== true || requiresApproval) {
        const reason =
          toolDef.writes !== false
            ? 'is a mutating action'
            : toolDef.idempotent !== true
              ? 'is not idempotent'
              : 'requires human approval';
        const outcome: ConnectorCallOutcome = {
          ok: false,
          status: 'error',
          code: 'CONNECTOR_READ_ONLY_VIOLATION',
          tool: toolDef.name,
          connector: toolDef.connector,
          error: `Connector tool "${toolDef.name}" ${reason} and cannot be executed via connector_read. Use connector_call instead.`,
          statusCode: 400,
        };
        return {
          type: 'libfx.tool-result',
          text: redactSecretText(JSON.stringify(outcome)),
          images: [],
          isError: true,
        };
      }

      const outcome = await broker.callTool({
        tool: toolDef.name,
        args,
        sessionId: context.sessionId,
        signal: context.signal,
        waitForDecision: false,
      });
      const serialized = redactSecretText(JSON.stringify(outcome));
      return {
        type: 'libfx.tool-result',
        text: serialized,
        images: [],
        isError: !outcome.ok,
      };
    },
  };

  const callTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'connector_call',
    description:
      'Execute a mutating or approval-gated Agent-Identity Connector action discovered via connector_search_tools on the host (zero secrets enter container; high-risk mutations enforce SHA-256 argument-hash approval in Needs You). Prefer connector_read for read-only actions (hostTool="connector_read") so multiple reads run in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Exact connector tool name returned by connector_search_tools.',
        },
        args: {
          type: 'object',
          description: 'Arguments matching the discovered tool inputSchema.',
        },
        waitForApproval: {
          type: 'boolean',
          description:
            'When true (default for interactive sessions), pause until the human approves or denies in the Needs You tray.',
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
      const waitForDecision = input.waitForApproval !== false;
      const outcome = await broker.callTool({
        tool,
        args,
        sessionId: context.sessionId,
        signal: context.signal,
        waitForDecision,
      });
      const serialized = redactSecretText(JSON.stringify(outcome));
      return {
        type: 'libfx.tool-result',
        text: serialized,
        images: [],
        isError: !outcome.ok,
      };
    },
  };

  return [searchTool, readTool, callTool];
}

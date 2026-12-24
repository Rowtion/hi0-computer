import { normalizeLocale, t } from '../i18n';

export const MCP_TOKEN_PLACEHOLDER = '<YOUR_HI0_TOKEN>';

export function resolveMcpEndpoint(origin?: string): string {
  const fallbackOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:1108';
  const baseOrigin = (origin || fallbackOrigin).replace(/\/+$/, '');
  return `${baseOrigin}/mcp`;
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
  const resolvedLocale = normalizeLocale(options.locale) ?? undefined;
  return t(
    'onboarding.customAgent.connectPrompt',
    { endpoint, token: bearerValue },
    resolvedLocale,
  );
}

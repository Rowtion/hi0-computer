export const SETTINGS_ROUTES = [
  'general',
  'general/about',
  'general/diagnostics',
  'general/licenses',
  'general/maintenance',
  'general/shortcuts',
  'appearance',
  'voice',
  'connectors',
  'agent',
  'mcp',
  'network',
] as const;

export type SettingsRouteId = (typeof SETTINGS_ROUTES)[number];

export const SETTINGS_OPEN_TARGETS = [...SETTINGS_ROUTES, 'close'] as const;

export type SettingsOpenTarget = (typeof SETTINGS_OPEN_TARGETS)[number];

const SETTINGS_ROUTE_SET: ReadonlySet<string> = new Set(SETTINGS_ROUTES);

export function isSettingsRouteId(raw: unknown): raw is SettingsRouteId {
  return typeof raw === 'string' && SETTINGS_ROUTE_SET.has(raw);
}

const BRAND_AND_ACRONYM_TOKENS: Record<string, string> = {
  api: 'API',
  cli: 'CLI',
  cpu: 'CPU',
  github: 'GitHub',
  gpu: 'GPU',
  http: 'HTTP',
  https: 'HTTPS',
  id: 'ID',
  json: 'JSON',
  mcp: 'MCP',
  os: 'OS',
  pr: 'PR',
  prs: 'PRs',
  sha: 'SHA',
  slack: 'Slack',
  ssh: 'SSH',
  telegram: 'Telegram',
  ui: 'UI',
  url: 'URL',
  vm: 'VM',
  wsl: 'WSL',
};

export function humanizeIdentifier(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return '';
  const words = spaced.split(' ').map((word, index) => {
    const lower = word.toLowerCase();
    const mapped = BRAND_AND_ACRONYM_TOKENS[lower];
    if (mapped) return mapped;
    if (index === 0) {
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    }
    return lower;
  });
  return words.join(' ');
}

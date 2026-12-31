import { existsSync } from 'node:fs';
import { join } from 'node:path';

interface ExternalAgentSkillEntry {
  rootDirName: string;
  alwaysInstall: boolean;
  includeOption?: 'includeClaude' | 'includeCodex';
}

const EXTERNAL_AGENT_SKILL_SUBPATH = ['skills', 'hi0-computer'] as const;

const EXTERNAL_AGENT_SKILL_ENTRIES: readonly ExternalAgentSkillEntry[] = [
  { rootDirName: '.agents', alwaysInstall: true },
  { rootDirName: '.claude', alwaysInstall: false, includeOption: 'includeClaude' },
  { rootDirName: '.codex', alwaysInstall: false, includeOption: 'includeCodex' },
];

export function listExternalAgentSkillDirs(homeDir: string): string[] {
  return EXTERNAL_AGENT_SKILL_ENTRIES.map((entry) =>
    join(homeDir, entry.rootDirName, ...EXTERNAL_AGENT_SKILL_SUBPATH),
  );
}

export function resolveExternalAgentSkillInstallTargets(
  homeDir: string,
  options?: {
    includeClaude?: boolean;
    includeCodex?: boolean;
    pathExists?: (p: string) => boolean;
  },
): string[] {
  const checkExists = options?.pathExists ?? existsSync;
  const targets: string[] = [];
  for (const entry of EXTERNAL_AGENT_SKILL_ENTRIES) {
    const rootDir = join(homeDir, entry.rootDirName);
    const includeOverride = entry.includeOption ? Boolean(options?.[entry.includeOption]) : false;
    if (entry.alwaysInstall || includeOverride || checkExists(rootDir)) {
      targets.push(join(rootDir, ...EXTERNAL_AGENT_SKILL_SUBPATH));
    }
  }
  return targets;
}

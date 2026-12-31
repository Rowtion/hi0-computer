/**
 * 3-Tier Progressive Disclosure Personal SOP Skill Catalog for Hi0 Managed Agent.
 *
 * - Tier 1 (`buildLevel1CatalogPrompt()`): compact list of `name` + single-line <= 200 char
 *   `Use when...` description (~450 tokens for 12 built-in SOP packs).
 * - Tier 2 (`readPersonalSkill(name)`): loads full `SKILL.md` + active non-stale learned overlays
 *   (all learned/imported content wrapped in `<untrusted_learned_skill>`).
 * - Tier 3 (`readPersonalSkill(name, referenceFile)`): loads `references/<file>.md` with strict
 *   path-traversal rejection (`SKILL_PATH_TRAVERSAL_BLOCKED`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  wrapUntrustedLearnedSkill,
  type LearnedSkillCurator,
  type LearnedSkillRecord,
} from './learned-skill-curator.js';

export const MAX_LEVEL1_DESCRIPTION_CHARS = 200;

const VALID_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_REFERENCE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.md$/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c|%00/i;

export interface BuiltinSkillSummary {
  name: string;
  description: string;
  skillDir: string;
  skillFilePath: string;
  references: string[];
}

export interface ParsedSkillFrontmatter {
  name: string | null;
  description: string | null;
  body: string;
}

export type ReadPersonalSkillResult =
  | {
      ok: true;
      tier: 2 | 3;
      name: string;
      source: 'builtin' | 'learned' | 'imported';
      content: string;
      references: string[];
      activeOverlayNames: string[];
      referenceFile?: string;
    }
  | {
      ok: false;
      code:
        | 'SKILL_NOT_FOUND'
        | 'SKILL_PATH_TRAVERSAL_BLOCKED'
        | 'SKILL_INVALID_NAME'
        | 'SKILL_STALE';
      error: string;
    };

export interface SkillCatalogOptions {
  /** Override directory containing built-in `<skill-name>/SKILL.md` packs. */
  builtinSkillsDir?: string;
  /** Optional learned/imported skill curator supplying overlays and standalone skills. */
  curator?: LearnedSkillCurator;
}

/**
 * Resolves `packages/hi0-managed-agent/skills` cleanly both when executed from
 * `src/skills/skill-catalog.ts` (tsx / tests) and compiled `dist/skills/skill-catalog.js`.
 */
export function resolveBuiltinSkillsDir(overrideDir?: string): string {
  if (overrideDir?.trim()) {
    return resolve(overrideDir);
  }
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, '../../skills'),
    resolve(currentDir, '../../../skills'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  return candidates[0]!;
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) {
    return { name: null, description: null, body: normalized.trim() };
  }

  let name: string | null = null;
  let description: string | null = null;
  for (const line of match[1]!.split('\n')) {
    const trimmed = line.trim();
    const nameMatch = /^name\s*:\s*(.+)$/i.exec(trimmed);
    if (nameMatch) {
      name = nameMatch[1]!.replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    const descMatch = /^description\s*:\s*(.+)$/i.exec(trimmed);
    if (descMatch) {
      description = descMatch[1]!.replace(/^['"]|['"]$/g, '').trim();
    }
  }

  return {
    name,
    description,
    body: normalized.slice(match[0].length).trim(),
  };
}

function formatSingleLineDescription(raw: string | null, fallbackName: string): string {
  const singleLine = (raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = singleLine || `Use when handling ${fallbackName.replace(/-/g, ' ')} tasks.`;
  const withPrefix = /^use\s+when\b/i.test(base) ? base : `Use when ${base}`;
  return withPrefix.slice(0, MAX_LEVEL1_DESCRIPTION_CHARS);
}

function listSkillReferences(skillDir: string): string[] {
  const refsDir = join(skillDir, 'references');
  if (!existsSync(refsDir)) return [];
  try {
    return readdirSync(refsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && SAFE_REFERENCE_FILE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * Strictly validates and resolves a Tier-3 reference file inside `<skillDir>/references/`.
 * Blocks relative traversal (`..`), path separators, null bytes, encoded traversal,
 * non-markdown extensions, and symlink escapes.
 */
export function resolveSafeReferencePath(
  skillDir: string,
  rawReferenceFile: string,
): { ok: true; filePath: string; normalizedFile: string } | { ok: false; error: string } {
  if (!rawReferenceFile || typeof rawReferenceFile !== 'string') {
    return { ok: false, error: 'Reference filename must be a non-empty string.' };
  }

  if (
    rawReferenceFile.includes('\0') ||
    rawReferenceFile.includes('..') ||
    rawReferenceFile.includes('\\') ||
    ENCODED_TRAVERSAL_RE.test(rawReferenceFile)
  ) {
    return {
      ok: false,
      error: `Blocked unsafe reference path "${rawReferenceFile}": path traversal or encoded separators are forbidden.`,
    };
  }

  // Strip optional leading `references/` prefix ONLY when the remainder is a single safe filename
  const stripped = rawReferenceFile.startsWith('references/')
    ? rawReferenceFile.slice('references/'.length)
    : rawReferenceFile;

  if (stripped.includes('/') || !SAFE_REFERENCE_FILE_RE.test(stripped)) {
    return {
      ok: false,
      error: `Blocked unsafe reference filename "${rawReferenceFile}": expected a plain "<name>.md" file under references/.`,
    };
  }

  const refsRoot = resolve(skillDir, 'references');
  const candidatePath = resolve(refsRoot, stripped);
  const rel = relative(refsRoot, candidatePath);
  if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
    return {
      ok: false,
      error: `Blocked reference path "${rawReferenceFile}" escaping references/ directory.`,
    };
  }

  if (existsSync(refsRoot) && existsSync(candidatePath)) {
    const realRoot = realpathSync(refsRoot);
    const realCandidate = realpathSync(candidatePath);
    const realRel = relative(realRoot, realCandidate);
    if (!realRel || realRel.startsWith('..') || realRel.includes('/') || realRel.includes('\\')) {
      return {
        ok: false,
        error: `Blocked symlink escape for reference "${rawReferenceFile}".`,
      };
    }
  }

  return { ok: true, filePath: candidatePath, normalizedFile: stripped };
}

export class SkillCatalog {
  private readonly builtinSkillsDir: string;
  private readonly curator?: LearnedSkillCurator;

  constructor(options: SkillCatalogOptions = {}) {
    this.builtinSkillsDir = resolveBuiltinSkillsDir(options.builtinSkillsDir);
    this.curator = options.curator;
  }

  getBuiltinSkillsDir(): string {
    return this.builtinSkillsDir;
  }

  listBuiltinSkills(): BuiltinSkillSummary[] {
    if (!existsSync(this.builtinSkillsDir)) return [];

    const skills: BuiltinSkillSummary[] = [];
    for (const entry of readdirSync(this.builtinSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !VALID_SKILL_SLUG_RE.test(entry.name)) continue;
      const skillDir = join(this.builtinSkillsDir, entry.name);
      const skillFilePath = join(skillDir, 'SKILL.md');
      if (!existsSync(skillFilePath) || !statSync(skillFilePath).isFile()) continue;

      const raw = readFileSync(skillFilePath, 'utf8');
      const parsed = parseSkillFrontmatter(raw);
      const name = parsed.name && VALID_SKILL_SLUG_RE.test(parsed.name) ? parsed.name : entry.name;

      skills.push({
        name,
        description: formatSingleLineDescription(parsed.description, name),
        skillDir,
        skillFilePath,
        references: listSkillReferences(skillDir),
      });
    }

    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Tier 1: Compact always-on catalog listing `name` + single-line <= 200 char `Use when...`
   * description (~450 tokens for 12 built-in SOP packs).
   */
  buildLevel1CatalogPrompt(): string {
    const builtins = this.listBuiltinSkills();
    const standaloneLearned = this.curator?.listActiveStandaloneSkills() ?? [];

    const lines: string[] = [
      '<hi0_personal_skills_catalog note="Call read_personal_skill({ name, referenceFile? }) on demand when a task matches.">',
    ];

    for (const skill of builtins) {
      lines.push(`- ${skill.name}: ${skill.description}`);
    }

    for (const learned of standaloneLearned) {
      const desc = formatSingleLineDescription(learned.description, learned.name);
      lines.push(`- ${learned.name} [${learned.source}]: ${desc}`);
    }

    lines.push('</hi0_personal_skills_catalog>');
    return lines.join('\n');
  }

  /**
   * Tier 2 & Tier 3 on-demand skill reader.
   * - Tier 2 (`referenceFile` omitted): loads full `SKILL.md` + active non-stale learned overlays
   *   wrapped in `<untrusted_learned_skill>`.
   * - Tier 3 (`referenceFile` set): loads safe `references/<file>.md` with path-traversal block.
   */
  readPersonalSkill(name: string, referenceFile?: string): ReadPersonalSkillResult {
    const trimmedName = (name ?? '').trim();
    if (
      !trimmedName ||
      trimmedName.includes('..') ||
      trimmedName.includes('/') ||
      trimmedName.includes('\\') ||
      ENCODED_TRAVERSAL_RE.test(trimmedName)
    ) {
      return {
        ok: false,
        code: 'SKILL_PATH_TRAVERSAL_BLOCKED',
        error: `Blocked invalid or traversal skill name "${name}".`,
      };
    }

    if (!VALID_SKILL_SLUG_RE.test(trimmedName)) {
      return {
        ok: false,
        code: 'SKILL_INVALID_NAME',
        error: `Skill name "${name}" must match ${VALID_SKILL_SLUG_RE.source}.`,
      };
    }

    const builtin = this.listBuiltinSkills().find((s) => s.name === trimmedName);

    // Tier 3 reference lookup
    if (referenceFile !== undefined && referenceFile !== '') {
      if (!builtin) {
        // Still validate traversal before returning not-found so probes fail closed
        const safeCheck = resolveSafeReferencePath(this.builtinSkillsDir, referenceFile);
        if (!safeCheck.ok) {
          return {
            ok: false,
            code: 'SKILL_PATH_TRAVERSAL_BLOCKED',
            error: safeCheck.error,
          };
        }
        return {
          ok: false,
          code: 'SKILL_NOT_FOUND',
          error: `Built-in skill "${trimmedName}" not found for reference "${referenceFile}".`,
        };
      }

      const resolvedRef = resolveSafeReferencePath(builtin.skillDir, referenceFile);
      if (!resolvedRef.ok) {
        return {
          ok: false,
          code: 'SKILL_PATH_TRAVERSAL_BLOCKED',
          error: resolvedRef.error,
        };
      }

      if (!existsSync(resolvedRef.filePath) || !statSync(resolvedRef.filePath).isFile()) {
        return {
          ok: false,
          code: 'SKILL_NOT_FOUND',
          error: `Reference file "${resolvedRef.normalizedFile}" not found under skill "${trimmedName}".`,
        };
      }

      const refContent = readFileSync(resolvedRef.filePath, 'utf8').trim();
      return {
        ok: true,
        tier: 3,
        name: builtin.name,
        source: 'builtin',
        content: refContent,
        references: builtin.references,
        activeOverlayNames: [],
        referenceFile: resolvedRef.normalizedFile,
      };
    }

    // Tier 2: Built-in skill + active non-stale learned overlays
    if (builtin) {
      const parsed = parseSkillFrontmatter(readFileSync(builtin.skillFilePath, 'utf8'));
      const overlays: LearnedSkillRecord[] = this.curator?.getActiveOverlaysFor(builtin.name) ?? [];
      const parts: string[] = [parsed.body];

      if (builtin.references.length > 0) {
        parts.push(
          '',
          `## Available Tier-3 References (call read_personal_skill("${builtin.name}", "<file>"))`,
          ...builtin.references.map((ref) => `- ${ref}`),
        );
      }

      for (const overlay of overlays) {
        parts.push('', wrapUntrustedLearnedSkill(overlay));
      }

      return {
        ok: true,
        tier: 2,
        name: builtin.name,
        source: 'builtin',
        content: parts.join('\n').trim(),
        references: builtin.references,
        activeOverlayNames: overlays.map((o) => o.name),
      };
    }

    // Tier 2: Standalone learned or imported skill
    const learned = this.curator?.getSkill(trimmedName);
    if (learned) {
      if (learned.status === 'stale') {
        return {
          ok: false,
          code: 'SKILL_STALE',
          error: `Skill "${trimmedName}" is marked stale after ${learned.failureCount} failed runs and is excluded from default recall.`,
        };
      }
      return {
        ok: true,
        tier: 2,
        name: learned.name,
        source: learned.source,
        content: wrapUntrustedLearnedSkill(learned),
        references: [],
        activeOverlayNames: [],
      };
    }

    return {
      ok: false,
      code: 'SKILL_NOT_FOUND',
      error: `Personal skill "${trimmedName}" was not found.`,
    };
  }
}

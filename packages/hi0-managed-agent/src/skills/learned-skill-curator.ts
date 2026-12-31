/**
 * Post-task PII-scrubbed, anti-injection self-learning & local import skill curator.
 *
 * Lifecycle invariants:
 * - Eligible after >= 4 successful tool steps (uses last <= 30 step summaries).
 * - Capacity: max 40 learned skills + max 40 imported skills.
 * - History: max 5 versions per skill with rollback (`rollbackSkillVersion`).
 * - Auto-stale: marks skill `stale` after 2 associated session failures (`STALE_FAILURE_THRESHOLD = 2`).
 * - Local importer compatible with `~/.claude/skills` and `~/.agents/skills` (20K char cap).
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stripHiddenUnicode } from '../memory/memory-provenance-gate.js';
import { openManagedSqliteDb } from '../sqlite-world.js';
import { runInSqliteSavepoint } from '../sqlite-world-recovery.js';
import {
  HIDDEN_UNICODE_RE,
  MAX_IMPORTED_SKILL_CHARS,
  PROMPT_INJECTION_ORDERS_RE,
  UNTRUSTED_LEARNED_SKILL_WARNING,
  sanitizeImportedSkillMarkdown,
  scanForSkillInjection,
  scrubSkillProcedureText,
  wrapUntrustedLearnedSkill,
  type ScrubSkillResult,
} from './skill-sanitizer.js';

export const MIN_TOOL_STEPS_FOR_LEARNING = 4;
export const MAX_TRAJECTORY_STEPS_FOR_SYNTHESIS = 30;
export const MAX_LEARNED_SKILLS = 40;
export const MAX_IMPORTED_SKILLS = 40;
export const MAX_CUSTOM_SKILL_CHARS = 6_000;
export const MAX_SKILL_HISTORY_VERSIONS = 5;
export const STALE_FAILURE_THRESHOLD = 2;

export type LearnedSkillSource = 'learned' | 'imported';
export type LearnedSkillStatus = 'active' | 'stale';

export interface LearnedSkillRecord {
  id: string;
  name: string;
  description: string;
  content: string;
  source: LearnedSkillSource;
  overlayFor: string | null;
  status: LearnedSkillStatus;
  version: number;
  successCount: number;
  failureCount: number;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

export interface LearnedSkillHistoryEntry {
  skillId: string;
  version: number;
  description: string;
  content: string;
  savedAt: number;
}

export interface SkillTrajectoryStep {
  toolName: string;
  summary: string;
  succeeded: boolean;
}

export interface SkillTaskTrace {
  skillName: string;
  description: string;
  overlayFor?: string | null;
  isMessagingTopic?: boolean;
  succeeded: boolean;
  toolSteps: readonly SkillTrajectoryStep[];
  knownNames?: readonly string[];
}

export interface ImportLocalSkillInput {
  name: string;
  rawMarkdown: string;
  overlayFor?: string | null;
}

export type SkillCurateResult =
  | { ok: true; skill: LearnedSkillRecord; droppedSteps: number; strippedHiddenChars: number }
  | {
      ok: false;
      code:
        | 'SKILL_INELIGIBLE'
        | 'SKILL_INJECTION_REJECTED'
        | 'SKILL_QUOTA_EXCEEDED'
        | 'SKILL_INVALID_INPUT';
      reason: string;
      violations?: string[];
    };

export type SkillImportResult =
  | {
      ok: true;
      skill: LearnedSkillRecord;
      strippedDirectives: string[];
      strippedHiddenChars: number;
    }
  | {
      ok: false;
      code: 'SKILL_INJECTION_REJECTED' | 'SKILL_QUOTA_EXCEEDED' | 'SKILL_INVALID_INPUT';
      reason: string;
      violations?: string[];
    };

export interface LearnedSkillCuratorOptions {
  db?: DatabaseSync;
  dbPath?: string;
  now?: () => number;
}

interface RawSkillRow {
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  overlay_for: string | null;
  status: string;
  version: number;
  success_count: number;
  failure_count: number;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

interface RawHistoryRow {
  skill_id: string;
  version: number;
  description: string;
  content: string;
  saved_at: number;
}

const VALID_SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS hi0_learned_skills (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
    content TEXT NOT NULL, source TEXT NOT NULL, overlay_for TEXT,
    status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
    success_count INTEGER NOT NULL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_hi0_learned_skills_overlay ON hi0_learned_skills(overlay_for, status);
  CREATE TABLE IF NOT EXISTS hi0_learned_skill_history (
    skill_id TEXT NOT NULL, version INTEGER NOT NULL, description TEXT NOT NULL,
    content TEXT NOT NULL, saved_at INTEGER NOT NULL, PRIMARY KEY (skill_id, version)
  );
`;

function rowToSkillRecord(row: RawSkillRow): LearnedSkillRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    content: row.content,
    source: row.source as LearnedSkillSource,
    overlayFor: row.overlay_for,
    status: row.status as LearnedSkillStatus,
    version: row.version,
    successCount: row.success_count,
    failureCount: row.failure_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  };
}

function normalizeSkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s/\\]+/g, '-')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
}

function ensureUseWhenDescription(raw: string, fallbackName: string): string {
  const clean = stripHiddenUnicode(raw).cleaned.replace(/\s+/g, ' ').trim();
  const base = clean || `Use when applying saved personal workflow hints for ${fallbackName}.`;
  return (/^use\s+when\b/i.test(base) ? base : `Use when ${base}`).slice(0, 200);
}

export class LearnedSkillCurator {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly nowFn: () => number;

  constructor(options: LearnedSkillCuratorOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openManagedSqliteDb(options.dbPath ?? ':memory:');
      this.ownsDb = true;
    }
    this.nowFn = options.now ?? (() => Date.now());
    this.db.exec(SCHEMA_SQL);
  }

  isEligibleForLearning(trace: SkillTaskTrace): boolean {
    return trace.succeeded === true && trace.toolSteps.length >= MIN_TOOL_STEPS_FOR_LEARNING;
  }

  private countBySource(source: LearnedSkillSource): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM hi0_learned_skills WHERE source = ?`)
      .get(source) as unknown as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private upsertSkillWithHistory(params: {
    name: string;
    description: string;
    content: string;
    source: LearnedSkillSource;
    overlayFor: string | null;
    nowMs: number;
  }): { ok: true; skill: LearnedSkillRecord } | { ok: false; code: 'SKILL_QUOTA_EXCEEDED'; reason: string } {
    const existing = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE name = ?`)
      .get(params.name) as unknown as RawSkillRow | undefined;

    const maxQuota = params.source === 'learned' ? MAX_LEARNED_SKILLS : MAX_IMPORTED_SKILLS;
    if (!existing && this.countBySource(params.source) >= maxQuota) {
      return {
        ok: false,
        code: 'SKILL_QUOTA_EXCEEDED',
        reason: `Reached maximum quota of ${maxQuota} ${params.source} skills.`,
      };
    }

    let savedRecord!: LearnedSkillRecord;
    runInSqliteSavepoint(this.db, 'hi0_skill_upsert', () => {
      if (existing) {
        const nextVersion = existing.version + 1;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO hi0_learned_skill_history (skill_id, version, description, content, saved_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(existing.id, existing.version, existing.description, existing.content, existing.updated_at);

        this.db
          .prepare(
            `DELETE FROM hi0_learned_skill_history
             WHERE skill_id = ? AND version NOT IN (
               SELECT version FROM hi0_learned_skill_history WHERE skill_id = ? ORDER BY version DESC LIMIT ?
             )`,
          )
          .run(existing.id, existing.id, MAX_SKILL_HISTORY_VERSIONS);

        this.db
          .prepare(
            `UPDATE hi0_learned_skills
             SET description = ?, content = ?, overlay_for = ?, status = 'active',
                 version = ?, failure_count = 0, updated_at = ?
             WHERE id = ?`,
          )
          .run(params.description, params.content, params.overlayFor, nextVersion, params.nowMs, existing.id);

        const refreshed = this.db
          .prepare(`SELECT * FROM hi0_learned_skills WHERE id = ?`)
          .get(existing.id) as unknown as RawSkillRow;
        savedRecord = rowToSkillRecord(refreshed);
      } else {
        const id = `skl_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO hi0_learned_skills (
               id, name, description, content, source, overlay_for, status, version,
               success_count, failure_count, created_at, updated_at, last_used_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, 0, 0, ?, ?, NULL)`,
          )
          .run(
            id,
            params.name,
            params.description,
            params.content,
            params.source,
            params.overlayFor,
            params.nowMs,
            params.nowMs,
          );
        const inserted = this.db
          .prepare(`SELECT * FROM hi0_learned_skills WHERE id = ?`)
          .get(id) as unknown as RawSkillRow;
        savedRecord = rowToSkillRecord(inserted);
      }
    });

    return { ok: true, skill: savedRecord };
  }

  curateFromTaskTrace(
    trace: SkillTaskTrace,
    options?: { draftBody?: string; nowMs?: number },
  ): SkillCurateResult {
    if (!this.isEligibleForLearning(trace)) {
      return {
        ok: false,
        code: 'SKILL_INELIGIBLE',
        reason: `Skill learning requires a succeeded run with >= ${MIN_TOOL_STEPS_FOR_LEARNING} tool steps.`,
      };
    }

    const name = normalizeSkillName(trace.skillName);
    if (!VALID_SKILL_NAME_RE.test(name)) {
      return { ok: false, code: 'SKILL_INVALID_INPUT', reason: `Invalid learned skill name: "${trace.skillName}".` };
    }

    const recentSteps = trace.toolSteps.slice(-MAX_TRAJECTORY_STEPS_FOR_SYNTHESIS);
    const rawDraft =
      options?.draftBody ??
      [
        `# Learned Workflow: ${name}`,
        '',
        '## Observed Steps',
        ...recentSteps.map((s, idx) => `${idx + 1}. [${s.toolName}] ${s.summary}`),
      ].join('\n');

    const rawScan = scanForSkillInjection(`${trace.description}\n${rawDraft}`);
    if (!rawScan.safe) {
      return {
        ok: false,
        code: 'SKILL_INJECTION_REJECTED',
        reason: `Rejected learned skill draft due to firewall violations: ${rawScan.violations.join(', ')}`,
        violations: rawScan.violations,
      };
    }

    const isMessagingTopic =
      trace.isMessagingTopic === true ||
      /(?:inbox|mail|email|message|messaging|comms)/i.test(`${name} ${trace.overlayFor ?? ''}`);

    const scrubbed = scrubSkillProcedureText(rawDraft, { isMessagingTopic, knownNames: trace.knownNames });
    const scrubbedDesc = scrubSkillProcedureText(trace.description, {
      isMessagingTopic,
      knownNames: trace.knownNames,
    });

    const postScan = scanForSkillInjection(`${scrubbedDesc.scrubbed}\n${scrubbed.scrubbed}`);
    if (!postScan.safe) {
      return {
        ok: false,
        code: 'SKILL_INJECTION_REJECTED',
        reason: `Rejected learned skill after scrubbing: ${postScan.violations.join(', ')}`,
        violations: postScan.violations,
      };
    }

    const finalContent = scrubbed.scrubbed.slice(0, MAX_CUSTOM_SKILL_CHARS);
    if (!finalContent) {
      return { ok: false, code: 'SKILL_INVALID_INPUT', reason: 'Skill content became empty after scrubbing.' };
    }

    const saved = this.upsertSkillWithHistory({
      name,
      description: ensureUseWhenDescription(scrubbedDesc.scrubbed, name),
      content: finalContent,
      source: 'learned',
      overlayFor: trace.overlayFor ? normalizeSkillName(trace.overlayFor) : null,
      nowMs: options?.nowMs ?? this.nowFn(),
    });
    if (!saved.ok) return saved;

    return {
      ok: true,
      skill: saved.skill,
      droppedSteps: scrubbed.droppedSteps,
      strippedHiddenChars: scrubbed.strippedHiddenChars + scrubbedDesc.strippedHiddenChars,
    };
  }

  importLocalSkill(input: ImportLocalSkillInput, nowMs: number = this.nowFn()): SkillImportResult {
    const name = normalizeSkillName(input.name);
    if (!VALID_SKILL_NAME_RE.test(name)) {
      return { ok: false, code: 'SKILL_INVALID_INPUT', reason: `Invalid imported skill name: "${input.name}".` };
    }

    const sanitized = sanitizeImportedSkillMarkdown(input.rawMarkdown ?? '');
    if (!sanitized.sanitized) {
      return { ok: false, code: 'SKILL_INVALID_INPUT', reason: 'Imported skill markdown is empty after sanitization.' };
    }

    const scan = scanForSkillInjection(sanitized.sanitized);
    if (!scan.safe) {
      return {
        ok: false,
        code: 'SKILL_INJECTION_REJECTED',
        reason: `Rejected imported skill "${name}" due to firewall violations: ${scan.violations.join(', ')}`,
        violations: scan.violations,
      };
    }

    const saved = this.upsertSkillWithHistory({
      name,
      description: ensureUseWhenDescription(sanitized.description, name),
      content: sanitized.sanitized,
      source: 'imported',
      overlayFor: input.overlayFor ? normalizeSkillName(input.overlayFor) : null,
      nowMs,
    });
    if (!saved.ok) return saved;

    return {
      ok: true,
      skill: saved.skill,
      strippedDirectives: sanitized.strippedDirectives,
      strippedHiddenChars: sanitized.strippedHiddenChars,
    };
  }

  importSkillsFromDirectory(
    dirPath: string,
    nowMs: number = this.nowFn(),
  ): { imported: LearnedSkillRecord[]; rejected: Array<{ file: string; reason: string }> } {
    const resolvedDir = resolve(dirPath);
    const imported: LearnedSkillRecord[] = [];
    const rejected: Array<{ file: string; reason: string }> = [];
    if (!existsSync(resolvedDir)) return { imported, rejected };

    for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(resolvedDir, entry.name);
      let skillFile: string | null = null;
      let skillName = '';

      if (entry.isDirectory()) {
        const candidate = join(fullPath, 'SKILL.md');
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          skillFile = candidate;
          skillName = entry.name;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        skillFile = fullPath;
        skillName = basename(entry.name, '.md');
      }
      if (!skillFile) continue;

      const res = this.importLocalSkill({ name: skillName, rawMarkdown: readFileSync(skillFile, 'utf8') }, nowMs);
      if (res.ok) imported.push(res.skill);
      else rejected.push({ file: skillFile, reason: res.reason });
    }
    return { imported, rejected };
  }

  recordSkillOutcome(
    name: string,
    outcome: 'success' | 'failure',
    nowMs: number = this.nowFn(),
  ): LearnedSkillRecord | null {
    const existing = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE name = ?`)
      .get(normalizeSkillName(name)) as unknown as RawSkillRow | undefined;
    if (!existing) return null;

    if (outcome === 'failure') {
      const nextFailures = existing.failure_count + 1;
      const nextStatus: LearnedSkillStatus =
        nextFailures >= STALE_FAILURE_THRESHOLD ? 'stale' : (existing.status as LearnedSkillStatus);
      this.db
        .prepare(
          `UPDATE hi0_learned_skills SET failure_count = ?, status = ?, last_used_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(nextFailures, nextStatus, nowMs, nowMs, existing.id);
    } else {
      this.db
        .prepare(`UPDATE hi0_learned_skills SET success_count = success_count + 1, last_used_at = ? WHERE id = ?`)
        .run(nowMs, existing.id);
    }

    const updated = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE id = ?`)
      .get(existing.id) as unknown as RawSkillRow;
    return rowToSkillRecord(updated);
  }

  getSkillHistory(name: string): LearnedSkillHistoryEntry[] {
    const existing = this.getSkill(name);
    if (!existing) return [];
    const rows = this.db
      .prepare(`SELECT * FROM hi0_learned_skill_history WHERE skill_id = ? ORDER BY version DESC`)
      .all(existing.id) as unknown as RawHistoryRow[];
    return rows.map((r) => ({
      skillId: r.skill_id,
      version: r.version,
      description: r.description,
      content: r.content,
      savedAt: r.saved_at,
    }));
  }

  rollbackSkillVersion(
    name: string,
    targetVersion?: number,
    nowMs: number = this.nowFn(),
  ): { ok: boolean; skill?: LearnedSkillRecord; reason?: string } {
    const existing = this.getSkill(name);
    if (!existing) return { ok: false, reason: `Learned skill "${name}" not found.` };

    const historyRow = (
      targetVersion !== undefined
        ? this.db
            .prepare(`SELECT * FROM hi0_learned_skill_history WHERE skill_id = ? AND version = ?`)
            .get(existing.id, targetVersion)
        : this.db
            .prepare(`SELECT * FROM hi0_learned_skill_history WHERE skill_id = ? ORDER BY version DESC LIMIT 1`)
            .get(existing.id)
    ) as unknown as RawHistoryRow | undefined;

    if (!historyRow) return { ok: false, reason: `No historical version found to roll back "${name}".` };

    runInSqliteSavepoint(this.db, 'hi0_skill_rollback', () => {
      this.db
        .prepare(
          `UPDATE hi0_learned_skills
           SET description = ?, content = ?, version = ?, status = 'active', failure_count = 0, updated_at = ?
           WHERE id = ?`,
        )
        .run(historyRow.description, historyRow.content, historyRow.version, nowMs, existing.id);
      this.db
        .prepare(`DELETE FROM hi0_learned_skill_history WHERE skill_id = ? AND version = ?`)
        .run(existing.id, historyRow.version);
    });

    const refreshed = this.getSkill(name);
    return refreshed ? { ok: true, skill: refreshed } : { ok: false, reason: 'Rollback failed.' };
  }

  getSkill(name: string): LearnedSkillRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE name = ?`)
      .get(normalizeSkillName(name)) as unknown as RawSkillRow | undefined;
    return row ? rowToSkillRecord(row) : null;
  }

  getActiveOverlaysFor(builtinSkillName: string): LearnedSkillRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE overlay_for = ? AND status = 'active' ORDER BY updated_at DESC`)
      .all(normalizeSkillName(builtinSkillName)) as unknown as RawSkillRow[];
    return rows.map(rowToSkillRecord);
  }

  listActiveStandaloneSkills(): LearnedSkillRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM hi0_learned_skills WHERE overlay_for IS NULL AND status = 'active' ORDER BY name ASC`)
      .all() as unknown as RawSkillRow[];
    return rows.map(rowToSkillRecord);
  }

  listAllSkills(options?: { source?: LearnedSkillSource; includeStale?: boolean }): LearnedSkillRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM hi0_learned_skills ORDER BY updated_at DESC`)
      .all() as unknown as RawSkillRow[];
    return rows
      .map(rowToSkillRecord)
      .filter((s) => (options?.source ? s.source === options.source : true))
      .filter((s) => (options?.includeStale === false ? s.status === 'active' : true));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

export {
  HIDDEN_UNICODE_RE,
  MAX_IMPORTED_SKILL_CHARS,
  PROMPT_INJECTION_ORDERS_RE,
  UNTRUSTED_LEARNED_SKILL_WARNING,
  sanitizeImportedSkillMarkdown,
  scanForSkillInjection,
  scrubSkillProcedureText,
  wrapUntrustedLearnedSkill,
  type ScrubSkillResult,
};

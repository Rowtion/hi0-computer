import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecretText } from '../redaction.js';
import {
  hardenVaultDirectory,
  hardenVaultDirectoryAsync,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
  writeAtomicSecureAsync,
} from '../windows-vault-protection.js';

interface ConnectorCursorSnapshot {
  github: {
    lastEtag: string | null;
    processedMentionIds: string[];
  };
  telegram: {
    lastUpdateOffset: number;
  };
}

interface PersistedConnectorCursorsFile {
  version: 1;
  updatedAt: number;
  github: {
    lastEtag: string | null;
    processedMentionIds: string[];
  };
  telegram: {
    lastUpdateOffset: number;
  };
}

type CursorLoadResult =
  | { status: 'missing' }
  | { status: 'corrupted' }
  | { status: 'loaded'; cursors: ConnectorCursorSnapshot };

interface ConnectorCursorStoreOptions {
  connectorsDir: string | null;
  vaultProtection?: WindowsVaultProtectionRuntime;
  debounceMs?: number;
  maxWaitMs?: number;
  getSnapshot: () => ConnectorCursorSnapshot;
  normalizeMentionIds: (ids: readonly string[] | undefined) => string[];
}

const DEFAULT_DEBOUNCE_MS = 100;
const DEFAULT_MAX_WAIT_MS = 500;

/**
 * Coalesced, single-flight async sidecar store for high-churn connector polling cursors
 * (`<dataDir>/connectors/cursors.json`).
 *
 * Security invariants:
 * - Strictly stores non-secret polling cursors (`lastEtag`, `processedMentionIds`, `lastUpdateOffset`).
 * - Never stores tokens, PEM keys, webhook secrets, or master key material.
 * - Hardens directory (`0700` / Windows owner-only ACL) and file (`0600` / Windows owner-only ACL)
 *   asynchronously via `hardenVaultDirectoryAsync` and `writeAtomicSecureAsync`.
 */
export class ConnectorCursorStore {
  private readonly connectorsDir: string | null;
  private readonly cursorsFilePath: string | null;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly getSnapshot: () => ConnectorCursorSnapshot;
  private readonly normalizeMentionIds: (ids: readonly string[] | undefined) => string[];

  private dirty = false;
  private firstDirtyAt = 0;
  private lastDirtyAt = 0;
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightWrite: Promise<void> | null = null;

  constructor(options: ConnectorCursorStoreOptions) {
    this.connectorsDir = options.connectorsDir;
    this.cursorsFilePath = options.connectorsDir
      ? join(options.connectorsDir, 'cursors.json')
      : null;
    this.vaultProtection = options.vaultProtection;
    this.debounceMs =
      typeof options.debounceMs === 'number' &&
      Number.isFinite(options.debounceMs) &&
      options.debounceMs >= 0
        ? options.debounceMs
        : DEFAULT_DEBOUNCE_MS;
    this.maxWaitMs =
      typeof options.maxWaitMs === 'number' &&
      Number.isFinite(options.maxWaitMs) &&
      options.maxWaitMs >= this.debounceMs
        ? options.maxWaitMs
        : Math.max(DEFAULT_MAX_WAIT_MS, this.debounceMs);
    this.getSnapshot = options.getSnapshot;
    this.normalizeMentionIds = options.normalizeMentionIds;
  }

  getFilePath(): string | null {
    return this.cursorsFilePath;
  }

  existsOnDisk(): boolean {
    return Boolean(this.cursorsFilePath && existsSync(this.cursorsFilePath));
  }

  loadFromDiskSync(): CursorLoadResult {
    if (!this.cursorsFilePath || !existsSync(this.cursorsFilePath)) {
      return { status: 'missing' };
    }
    try {
      const rawText = readFileSync(this.cursorsFilePath, 'utf8');
      const parsed = JSON.parse(rawText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('cursors.json root is not an object.');
      }
      const record = parsed as Record<string, unknown>;
      if (record.version !== 1) {
        throw new Error(`Unsupported cursors.json version: ${String(record.version)}`);
      }
      if (
        record.github !== undefined &&
        (typeof record.github !== 'object' || record.github === null || Array.isArray(record.github))
      ) {
        throw new Error('Invalid github cursor section in cursors.json.');
      }
      if (
        record.telegram !== undefined &&
        (typeof record.telegram !== 'object' ||
          record.telegram === null ||
          Array.isArray(record.telegram))
      ) {
        throw new Error('Invalid telegram cursor section in cursors.json.');
      }

      const gh = (record.github ?? {}) as Record<string, unknown>;
      const tg = (record.telegram ?? {}) as Record<string, unknown>;
      const lastEtag = typeof gh.lastEtag === 'string' ? gh.lastEtag : null;
      const processedMentionIds = this.normalizeMentionIds(
        Array.isArray(gh.processedMentionIds) ? (gh.processedMentionIds as string[]) : undefined,
      );
      const rawOffset = tg.lastUpdateOffset;
      const lastUpdateOffset =
        typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset >= 0
          ? rawOffset
          : 0;

      return {
        status: 'loaded',
        cursors: {
          github: { lastEtag, processedMentionIds },
          telegram: { lastUpdateOffset },
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
      console.warn(
        `[connector-vault] Failed to load cursors.json; falling back to default cursors (${redactSecretText(msg)})`,
      );
      return { status: 'corrupted' };
    }
  }

  scheduleWrite(): void {
    if (!this.cursorsFilePath) return;
    const now = Date.now();
    if (!this.dirty) {
      this.firstDirtyAt = now;
    }
    this.dirty = true;
    this.lastDirtyAt = now;

    if (!this.coalesceTimer) {
      this.armTimer(this.debounceMs);
    }
  }

  private armTimer(delayMs: number): void {
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      if (!this.dirty) return;
      const now = Date.now();
      const sinceLast = now - this.lastDirtyAt;
      const sinceFirst = now - this.firstDirtyAt;
      if (sinceLast < this.debounceMs && sinceFirst < this.maxWaitMs) {
        const nextDelay = Math.max(
          1,
          Math.min(this.debounceMs - sinceLast, this.maxWaitMs - sinceFirst),
        );
        this.armTimer(nextDelay);
        return;
      }
      void this.triggerWrite().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
        console.warn(
          `[connector-vault] Background cursors.json write failed (${redactSecretText(msg)})`,
        );
      });
    }, delayMs);
    this.coalesceTimer.unref?.();
  }

  async flush(): Promise<void> {
    this.clearTimers();
    if (!this.cursorsFilePath) {
      this.dirty = false;
      return;
    }
    while (this.inFlightWrite || this.dirty) {
      if (this.inFlightWrite) {
        await this.inFlightWrite;
      } else if (this.dirty) {
        await this.triggerWrite();
      }
    }
  }

  /**
   * Synchronously persists the current cursor snapshot (used for rare user-initiated
   * lifecycle operations such as disconnect and backup restore that already perform
   * synchronous `vault.enc.json` writes). If an async write is already in flight, marks
   * `dirty` so the in-flight loop rewrites the latest snapshot immediately upon completion.
   */
  persistSync(): void {
    this.clearTimers();
    if (!this.connectorsDir || !this.cursorsFilePath) {
      this.dirty = false;
      return;
    }
    const payload = this.buildPayload(this.getSnapshot());
    mkdirSync(this.connectorsDir, { recursive: true, mode: 0o700 });
    hardenVaultDirectory(this.connectorsDir, this.vaultProtection);
    writeAtomicSecure(
      this.cursorsFilePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      this.vaultProtection,
    );
    this.dirty = this.inFlightWrite !== null;
  }

  private clearTimers(): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
  }

  private buildPayload(snap: ConnectorCursorSnapshot): PersistedConnectorCursorsFile {
    return {
      version: 1,
      updatedAt: Date.now(),
      github: {
        lastEtag: snap.github.lastEtag,
        processedMentionIds: [...snap.github.processedMentionIds],
      },
      telegram: {
        lastUpdateOffset: snap.telegram.lastUpdateOffset,
      },
    };
  }

  private triggerWrite(): Promise<void> {
    if (this.inFlightWrite) {
      return this.inFlightWrite;
    }
    const run = (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          await this.writeSnapshotAsync(this.getSnapshot());
        }
      } catch (err) {
        this.dirty = true;
        throw err;
      } finally {
        this.inFlightWrite = null;
      }
    })();
    this.inFlightWrite = run;
    return run;
  }

  private async writeSnapshotAsync(snap: ConnectorCursorSnapshot): Promise<void> {
    if (!this.connectorsDir || !this.cursorsFilePath) return;
    const payload = this.buildPayload(snap);
    await mkdir(this.connectorsDir, { recursive: true, mode: 0o700 });
    await hardenVaultDirectoryAsync(this.connectorsDir, this.vaultProtection);
    await writeAtomicSecureAsync(
      this.cursorsFilePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      this.vaultProtection,
    );
  }
}

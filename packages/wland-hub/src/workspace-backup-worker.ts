import { parentPort, type TransferListItem } from 'node:worker_threads';
import {
  packWorkspaceBackupSync,
  type WorkspaceBackupExportInput,
} from './workspace-backup-helpers.js';
import {
  inspectWorkspaceBackupArchiveSync,
  stageWorkspaceBackupRestoreSync,
  WorkspaceBackupError,
} from './workspace-backup.js';

type WorkspaceBackupWorkerRequest =
  | {
      id: number;
      action: 'export';
      input: WorkspaceBackupExportInput;
    }
  | {
      id: number;
      action: 'inspect';
      archiveBuffer: ArrayBuffer;
    }
  | {
      id: number;
      action: 'stageRestore';
      archiveBuffer: ArrayBuffer;
      workDir: string;
    };

function toExactArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  return view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
    ? (view.buffer as ArrayBuffer)
    : (view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer);
}

if (parentPort) {
  parentPort.on('message', (msg: WorkspaceBackupWorkerRequest) => {
    try {
      if (msg.action === 'export') {
        const result = packWorkspaceBackupSync(msg.input);
        const archive = toExactArrayBuffer(result.archive);
        parentPort?.postMessage(
          {
            id: msg.id,
            ok: true,
            kind: 'export',
            filename: result.filename,
            archive,
            manifest: result.manifest,
          },
          [archive],
        );
        return;
      }

      if (msg.action === 'inspect') {
        const inspection = inspectWorkspaceBackupArchiveSync(Buffer.from(msg.archiveBuffer));
        parentPort?.postMessage({
          id: msg.id,
          ok: true,
          kind: 'inspect',
          inspection,
        });
        return;
      }

      if (msg.action === 'stageRestore') {
        const staged = stageWorkspaceBackupRestoreSync(Buffer.from(msg.archiveBuffer), msg.workDir);
        const transferList: TransferListItem[] = [];
        if (staged.profileBuffer) {
          transferList.push(staged.profileBuffer);
        }
        parentPort?.postMessage(
          {
            id: msg.id,
            ok: true,
            kind: 'stageRestore',
            staged,
          },
          transferList.length > 0 ? transferList : undefined,
        );
        return;
      }

      parentPort?.postMessage({
        id: (msg as { id: number }).id,
        ok: false,
        error: `Unknown workspace backup worker action: ${String((msg as { action?: unknown }).action)}`,
      });
    } catch (err) {
      if (err instanceof WorkspaceBackupError) {
        parentPort?.postMessage({
          id: msg.id,
          ok: true,
          kind: 'backupError',
          backupError: {
            status: err.status,
            code: err.code,
            message: err.message,
          },
        });
        return;
      }
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

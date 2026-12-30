import { parentPort } from 'node:worker_threads';
import {
  compileArtifactScriptInVm,
  type TransformArtifactScriptResult,
} from './artifacts/artifact-jsx.js';

interface ArtifactJsxWorkerRequest {
  id: number;
  filename: string;
  source: string;
  isTsOnly: boolean;
}

interface ArtifactJsxWorkerReply {
  id: number;
  ok: boolean;
  result?: TransformArtifactScriptResult;
  error?: string;
}

if (parentPort) {
  parentPort.on('message', (msg: ArtifactJsxWorkerRequest) => {
    try {
      const result = compileArtifactScriptInVm(msg.filename, msg.source, msg.isTsOnly);
      const reply: ArtifactJsxWorkerReply = {
        id: msg.id,
        ok: true,
        result,
      };
      parentPort?.postMessage(reply);
    } catch (err) {
      const reply: ArtifactJsxWorkerReply = {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      parentPort?.postMessage(reply);
    }
  });
}

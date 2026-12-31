import {
  BUFFER_HEADER,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_COMMIT,
  FRAME_CONN_CLOSE,
  FRAME_EVENT,
  isFullReplaceBufferFrame,
  MAX_SURFACE_BUFFER_PATCHES,
  retainImmutableBufferFrame,
  splitStreamV2Frames,
  SURFACE_DESTROYED,
  type SurfaceBufferEntry,
} from './display-mux-ledger.js';

export interface ViewerReplayState {
  queue: SurfaceBufferEntry[];
  queueHead: number;
  pendingLiveBySurface: Map<string, Buffer[]>;
  pendingLiveBytesBySurface: Map<string, number>;
  overflowedLiveSurfaces: Set<string>;
  pendingCommits: Map<string, Buffer>;
  sendSyncedOnComplete: boolean;
  markSyncedOnComplete: boolean;
}

export function createViewerReplayState(
  queue: SurfaceBufferEntry[],
  options?: { sendSyncedOnComplete?: boolean; markSyncedOnComplete?: boolean },
): ViewerReplayState {
  return {
    queue,
    queueHead: 0,
    pendingLiveBySurface: new Map<string, Buffer[]>(),
    pendingLiveBytesBySurface: new Map<string, number>(),
    overflowedLiveSurfaces: new Set<string>(),
    pendingCommits: new Map<string, Buffer>(),
    sendSyncedOnComplete: options?.sendSyncedOnComplete === true,
    markSyncedOnComplete: options?.markSyncedOnComplete === true,
  };
}

export function promotePendingLiveToReplayQueue(state: ViewerReplayState): void {
  if (state.pendingLiveBySurface.size > 0) {
    for (const [surfaceKey, frames] of state.pendingLiveBySurface.entries()) {
      for (const frame of frames) {
        state.queue.push({ surfaceKey, frame });
      }
    }
    state.pendingLiveBySurface.clear();
    state.pendingLiveBytesBySurface.clear();
  }
  if (state.pendingCommits.size > 0) {
    for (const [surfaceKey, frame] of state.pendingCommits.entries()) {
      state.queue.push({ surfaceKey, frame });
    }
    state.pendingCommits.clear();
  }
}

function pruneSurfaceFromReplayQueue(state: ViewerReplayState, match: (surfaceKey: string) => boolean): void {
  if (state.queueHead < state.queue.length) {
    const kept: SurfaceBufferEntry[] = [];
    for (let i = state.queueHead; i < state.queue.length; i++) {
      const entry = state.queue[i]!;
      if (!match(entry.surfaceKey)) {
        kept.push(entry);
      }
    }
    state.queue = kept;
    state.queueHead = 0;
  }
  for (const key of Array.from(state.pendingLiveBySurface.keys())) {
    if (match(key)) {
      state.pendingLiveBySurface.delete(key);
      state.pendingLiveBytesBySurface.delete(key);
    }
  }
  for (const key of Array.from(state.overflowedLiveSurfaces.keys())) {
    if (match(key)) {
      state.overflowedLiveSurfaces.delete(key);
    }
  }
  for (const key of Array.from(state.pendingCommits.keys())) {
    if (match(key)) {
      state.pendingCommits.delete(key);
    }
  }
}

export function holdLiveFramesDuringReplay(
  state: ViewerReplayState,
  buf: Buffer,
  maxSurfaceBufferBytes: number,
): void {
  for (const frame of splitStreamV2Frames(buf)) {
    if (frame.length === 0) continue;
    const t = frame[0];
    if (t === FRAME_CONN_CLOSE && frame.length >= 5) {
      const prefix = `${frame.readUInt32LE(1)}:`;
      pruneSurfaceFromReplayQueue(state, (key) => key.startsWith(prefix));
    } else if (t === FRAME_EVENT && frame.length >= 19) {
      const op = frame.readUInt16LE(1);
      if (op === 3 && frame.readUInt32LE(15) === SURFACE_DESTROYED) {
        const surfaceKey = `${frame.readUInt32LE(7)}:${frame.readUInt32LE(11)}`;
        pruneSurfaceFromReplayQueue(state, (key) => key === surfaceKey);
      }
    } else if ((t === FRAME_BUFFER || t === FRAME_BUFFER_LZ) && frame.length >= BUFFER_HEADER) {
      const surfaceKey = `${frame.readUInt32LE(1)}:${frame.readUInt32LE(5)}`;
      const retained = retainImmutableBufferFrame(frame, true);
      if (isFullReplaceBufferFrame(frame)) {
        pruneSurfaceFromReplayQueue(state, (key) => key === surfaceKey);
        state.pendingLiveBySurface.set(surfaceKey, [retained]);
        state.pendingLiveBytesBySurface.set(surfaceKey, retained.length);
      } else if (!state.overflowedLiveSurfaces.has(surfaceKey)) {
        const existing = state.pendingLiveBySurface.get(surfaceKey);
        const existingBytes = state.pendingLiveBytesBySurface.get(surfaceKey) ?? 0;
        const nextCount = (existing?.length ?? 0) + 1;
        const nextBytes = existingBytes + retained.length;
        if (nextCount > MAX_SURFACE_BUFFER_PATCHES || nextBytes > maxSurfaceBufferBytes) {
          pruneSurfaceFromReplayQueue(state, (key) => key === surfaceKey);
          state.overflowedLiveSurfaces.add(surfaceKey);
        } else if (existing) {
          existing.push(retained);
          state.pendingLiveBytesBySurface.set(surfaceKey, nextBytes);
        } else {
          state.pendingLiveBySurface.set(surfaceKey, [retained]);
          state.pendingLiveBytesBySurface.set(surfaceKey, nextBytes);
        }
      }
    } else if (t === FRAME_COMMIT && frame.length >= 9) {
      const surfaceKey = `${frame.readUInt32LE(1)}:${frame.readUInt32LE(5)}`;
      if (!state.overflowedLiveSurfaces.has(surfaceKey)) {
        state.pendingCommits.set(surfaceKey, retainImmutableBufferFrame(frame, true));
      }
    }
  }
}

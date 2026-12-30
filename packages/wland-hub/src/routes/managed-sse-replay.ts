import type { ManagedSessionEvent } from '@hi0/protocol';
import type { ManagedSseStream } from '../http-stream-lifecycle.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';

export const DEFAULT_SSE_REPLAY_MAX_EVENTS = 500;
export const DEFAULT_SSE_REPLAY_PAGE_SIZE = 50;
export const DEFAULT_SSE_MAX_BUFFERED_REPLAY_EVENTS = 1_000;

export type SharedSseFrameGetter = (namedEvents: boolean) => string;

export function createSharedSseFrameGetter(ev: ManagedSessionEvent): SharedSseFrameGetter {
  let serializedPayload: string | null = null;
  let defaultFrame: string | null = null;
  let namedFrame: string | null = null;
  return (namedEvents: boolean): string => {
    if (namedEvents) {
      if (namedFrame === null) {
        if (serializedPayload === null) {
          serializedPayload = JSON.stringify(ev);
        }
        namedFrame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${serializedPayload}\n\n`;
      }
      return namedFrame;
    }
    if (defaultFrame === null) {
      if (serializedPayload === null) {
        serializedPayload = JSON.stringify(ev);
      }
      defaultFrame = `id: ${ev.seq}\ndata: ${serializedPayload}\n\n`;
    }
    return defaultFrame;
  };
}

export interface BufferedReplayEvent {
  ev: ManagedSessionEvent;
  getFrame: SharedSseFrameGetter;
}

export interface ManagedSseReplayOptions {
  host: ManagedAgentHost;
  stream: ManagedSseStream;
  afterSeq: number;
  filterSessionId?: string;
  namedEvents: boolean;
  pageSize: number;
  maxEvents: number;
  bufferedDuringReplay: BufferedReplayEvent[];
  getLastSentSeq: () => number;
  setLastSentSeq: (seq: number) => void;
  formatEventFrame: (ev: ManagedSessionEvent) => string;
  onReplayComplete: () => void;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function waitForBackpressureIfNeeded(stream: ManagedSseStream): Promise<boolean> {
  if (stream.closed) return false;
  if (!stream.backpressured) return true;
  const drained = await stream.waitForDrain();
  return drained && !stream.closed;
}

/**
 * Replays missed events in bounded pages across event-loop ticks, pausing on
 * socket backpressure (`drain`) and smoothly draining any live events buffered
 * during catch-up while preserving monotonic `seq` ordering and deduplication.
 */
export async function streamManagedEventsReplay(options: ManagedSseReplayOptions): Promise<void> {
  const {
    host,
    stream,
    afterSeq,
    filterSessionId,
    namedEvents,
    bufferedDuringReplay,
    getLastSentSeq,
    setLastSentSeq,
    formatEventFrame,
    onReplayComplete,
  } = options;
  const pageSize = Math.max(1, Math.floor(options.pageSize));
  const maxEvents = Math.max(1, Math.floor(options.maxEvents));

  let cursorSeq = afterSeq;
  let remaining = maxEvents;

  while (remaining > 0 && !stream.closed) {
    const batchLimit = Math.min(pageSize, remaining);
    let pageCount = 0;

    if (typeof host.listEventFramesAfter === 'function') {
      const frames = host.listEventFramesAfter(cursorSeq, filterSessionId, batchLimit, {
        namedEvents,
      });
      pageCount = frames.length;
      if (pageCount === 0) break;

      for (let i = 0; i < frames.length; i += 1) {
        if (stream.closed) return;
        const item = frames[i]!;
        if (item.seq > cursorSeq) {
          cursorSeq = item.seq;
        }
        if (filterSessionId && item.sessionId !== filterSessionId) continue;
        if (item.seq <= getLastSentSeq()) continue;
        setLastSentSeq(item.seq);
        if (!stream.write(item.frame)) return;
        if (!(await waitForBackpressureIfNeeded(stream))) return;
      }
    } else {
      const events = host.listEventsAfter(cursorSeq, filterSessionId, batchLimit);
      pageCount = events.length;
      if (pageCount === 0) break;

      for (let i = 0; i < events.length; i += 1) {
        if (stream.closed) return;
        const ev = events[i]!;
        if (ev.seq > cursorSeq) {
          cursorSeq = ev.seq;
        }
        if (filterSessionId && ev.sessionId !== filterSessionId) continue;
        if (ev.seq <= getLastSentSeq()) continue;
        setLastSentSeq(ev.seq);
        if (!stream.write(formatEventFrame(ev))) return;
        if (!(await waitForBackpressureIfNeeded(stream))) return;
      }
    }

    remaining -= pageCount;
    if (pageCount < batchLimit) break;

    if (remaining > 0 && !stream.closed) {
      if (stream.backpressured) {
        if (!(await waitForBackpressureIfNeeded(stream))) return;
      } else {
        await yieldToEventLoop();
      }
    }
  }

  while (bufferedDuringReplay.length > 0 && !stream.closed) {
    const batch = bufferedDuringReplay.splice(0, pageSize);
    for (let i = 0; i < batch.length; i += 1) {
      if (stream.closed) return;
      const item = batch[i]!;
      if (filterSessionId && item.ev.sessionId !== filterSessionId) continue;
      if (item.ev.seq <= getLastSentSeq()) continue;
      setLastSentSeq(item.ev.seq);
      if (!stream.write(item.getFrame(namedEvents))) return;
      if (!(await waitForBackpressureIfNeeded(stream))) return;
    }
    if (bufferedDuringReplay.length > 0 && !stream.closed) {
      await yieldToEventLoop();
    }
  }

  if (!stream.closed) {
    onReplayComplete();
  }
}

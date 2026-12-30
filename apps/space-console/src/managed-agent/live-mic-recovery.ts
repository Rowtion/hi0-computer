/**
 * Standard browser WebRTC AEC3 microphone constraints matching Google Gemini Live API,
 * ChatGPT Voice, ElevenLabs, and LiveKit production clients:
 * - Both primary (Google native `RTCPeerConnection` -> `<audio>`) and automatic fallback
 *   (`AudioWorklet` -> local `pc1 <-> pc2` loopback -> `<audio>`) play AI audio exclusively
 *   through a WebRTC `<audio>` sink, feeding the exact digital reference waveform into
 *   Chromium/WebKit's C++ AEC3 engine for ~40 dB echo cancellation without brittle JS RMS gates.
 */
export const LIVE_MIC_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const;

const MIC_DEVICE_CHANGE_DEBOUNCE_MS = 250;
const MAX_MIC_RECOVERY_RETRIES = 3;
const MAX_MIC_RECOVERY_PASSES = 6;

type MicDisconnectReason = 'track_ended' | 'devicechange';

export interface MicDisconnectRecoveryOptions {
  initialStream: MediaStream;
  mediaDevices?: Pick<
    MediaDevices,
    'getUserMedia' | 'addEventListener' | 'removeEventListener'
  > | null;
  isActive: () => boolean;
  onStreamReplaced: (
    nextStream: MediaStream,
    prevStream: MediaStream,
    reason: MicDisconnectReason,
  ) => Promise<void> | void;
  onRecoveryFailed: (error: unknown, reason: MicDisconnectReason) => void;
  deviceChangeDebounceMs?: number;
}

export interface PrewarmedMicEntry {
  promise: Promise<MediaStream>;
  stream: MediaStream | null;
  cancelled: boolean;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  detachEndedListeners: (() => void) | null;
}

export function isAudioStreamLive(stream: MediaStream | null | undefined): boolean {
  if (!stream || typeof stream.getAudioTracks !== 'function') return false;
  const tracks = stream.getAudioTracks();
  return tracks.length > 0 && tracks.some((t) => t.readyState === 'live');
}

export function stopMediaStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore
    }
  }
}

export function attachPrewarmTrackEndedListener(
  stream: MediaStream,
  onEnded: () => void,
): () => void {
  const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
  let detached = false;
  const cleanups: Array<() => void> = [];

  const handleEnded = () => {
    if (detached) return;
    onEnded();
  };

  for (const track of tracks) {
    if (
      typeof track.addEventListener === 'function' &&
      typeof track.removeEventListener === 'function'
    ) {
      try {
        track.addEventListener('ended', handleEnded);
        cleanups.push(() => {
          try {
            track.removeEventListener('ended', handleEnded);
          } catch {
            // Ignore
          }
        });
      } catch {
        // Ignore
      }
    } else {
      try {
        track.onended = handleEnded;
        cleanups.push(() => {
          try {
            if (track.onended === handleEnded) {
              track.onended = null;
            }
          } catch {
            // Ignore
          }
        });
      } catch {
        // Ignore
      }
    }
  }

  return () => {
    if (detached) return;
    detached = true;
    for (const fn of cleanups) {
      fn();
    }
  };
}

export async function acquireLiveMicStream(options: {
  claimedPrewarm: PrewarmedMicEntry | null;
  mediaDevices: Pick<MediaDevices, 'getUserMedia'>;
  constraints: MediaStreamConstraints;
  isActive?: () => boolean;
}): Promise<MediaStream> {
  const { claimedPrewarm, mediaDevices, constraints, isActive } = options;

  if (claimedPrewarm && !claimedPrewarm.cancelled) {
    let candidate: MediaStream | null = null;
    try {
      candidate = claimedPrewarm.stream ?? (await claimedPrewarm.promise);
    } catch {
      if (claimedPrewarm.stream) {
        stopMediaStreamTracks(claimedPrewarm.stream);
        claimedPrewarm.stream = null;
      }
      candidate = null;
    }

    if (candidate) {
      if (isActive && !isActive()) {
        stopMediaStreamTracks(candidate);
        throw new Error('Microphone acquisition aborted');
      }
      if (isAudioStreamLive(candidate)) {
        return candidate;
      }
      stopMediaStreamTracks(candidate);
    }
  } else if (claimedPrewarm?.stream) {
    stopMediaStreamTracks(claimedPrewarm.stream);
    claimedPrewarm.stream = null;
  }

  if (isActive && !isActive()) {
    throw new Error('Microphone acquisition aborted');
  }

  return mediaDevices.getUserMedia(constraints);
}

export function attachMicDisconnectRecovery(
  options: MicDisconnectRecoveryOptions,
): () => void {
  const mediaDevices = options.mediaDevices ?? null;
  const debounceMs = Math.max(0, options.deviceChangeDebounceMs ?? MIC_DEVICE_CHANGE_DEBOUNCE_MS);
  let currentStream = options.initialStream;
  let disposed = false;
  let recovering = false;
  let pendingReason: MicDisconnectReason | null = null;
  let deviceChangeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDeviceChangeTimer = () => {
    if (deviceChangeTimer) {
      clearTimeout(deviceChangeTimer);
      deviceChangeTimer = null;
    }
  };

  const enqueuePendingReason = (reason: MicDisconnectReason) => {
    if (pendingReason === 'track_ended') return;
    pendingReason = reason;
  };

  const detachTrackEnded = (stream: MediaStream) => {
    for (const track of stream.getAudioTracks()) {
      try {
        track.onended = null;
      } catch {
        // Ignore
      }
    }
  };

  const stopStreamTracks = (stream: MediaStream) => {
    detachTrackEnded(stream);
    stopMediaStreamTracks(stream);
  };

  const getPrimaryAudioDeviceId = (stream: MediaStream): string | null => {
    const track = stream.getAudioTracks()[0];
    if (!track || typeof track.getSettings !== 'function') return null;
    try {
      const id = track.getSettings()?.deviceId;
      return typeof id === 'string' && id.length > 0 ? id : null;
    } catch {
      return null;
    }
  };

  const attachTrackEnded = (stream: MediaStream) => {
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (disposed || !options.isActive()) return;
        void recover('track_ended');
      };
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    pendingReason = null;
    clearDeviceChangeTimer();
    detachTrackEnded(currentStream);
    if (mediaDevices && typeof mediaDevices.removeEventListener === 'function') {
      try {
        mediaDevices.removeEventListener('devicechange', onDeviceChange);
      } catch {
        // Ignore
      }
    }
  };

  const failRecovery = (err: unknown, reason: MicDisconnectReason) => {
    if (disposed || !options.isActive()) return;
    cleanup();
    options.onRecoveryFailed(err, reason);
  };

  const recover = async (initialReason: MicDisconnectReason) => {
    if (disposed || !options.isActive()) return;
    if (recovering) {
      if (initialReason === 'track_ended') {
        clearDeviceChangeTimer();
      }
      enqueuePendingReason(initialReason);
      return;
    }

    recovering = true;
    let activeReason: MicDisconnectReason | null = initialReason;
    let consecutiveDeadAttempts = 0;
    let totalPasses = 0;

    try {
      while (activeReason && !disposed && options.isActive()) {
        const reason = activeReason;
        activeReason = null;
        totalPasses += 1;
        clearDeviceChangeTimer();

        if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
          failRecovery(new Error('Microphone capture is unavailable.'), reason);
          return;
        }

        let nextStream: MediaStream;
        try {
          nextStream = await mediaDevices.getUserMedia({
            audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS },
          });
        } catch (err) {
          failRecovery(err, reason);
          return;
        }

        if (disposed || !options.isActive()) {
          stopStreamTracks(nextStream);
          return;
        }

        if (!isAudioStreamLive(nextStream)) {
          stopStreamTracks(nextStream);
          consecutiveDeadAttempts += 1;
          if (consecutiveDeadAttempts >= MAX_MIC_RECOVERY_RETRIES) {
            failRecovery(
              new Error('Microphone stream ended immediately after acquisition.'),
              reason,
            );
            return;
          }
          enqueuePendingReason(reason);
        } else {
          const isSameLiveDevice =
            reason === 'devicechange' &&
            isAudioStreamLive(currentStream) &&
            (() => {
              const prevDeviceId = getPrimaryAudioDeviceId(currentStream);
              const nextDeviceId = getPrimaryAudioDeviceId(nextStream);
              return Boolean(prevDeviceId && nextDeviceId && prevDeviceId === nextDeviceId);
            })();

          if (isSameLiveDevice) {
            stopStreamTracks(nextStream);
          } else {
            const prevStream = currentStream;
            detachTrackEnded(prevStream);
            currentStream = nextStream;
            attachTrackEnded(nextStream);
            try {
              await options.onStreamReplaced(nextStream, prevStream, reason);
            } catch (err) {
              failRecovery(err, reason);
              return;
            }
            stopStreamTracks(prevStream);
            if (disposed || !options.isActive()) return;
            if (isAudioStreamLive(currentStream)) {
              consecutiveDeadAttempts = 0;
            } else {
              consecutiveDeadAttempts += 1;
              if (consecutiveDeadAttempts >= MAX_MIC_RECOVERY_RETRIES) {
                failRecovery(
                  new Error('Microphone stream ended immediately after replacement.'),
                  'track_ended',
                );
                return;
              }
            }
          }
        }

        if (disposed || !options.isActive()) return;

        if (!isAudioStreamLive(currentStream)) {
          enqueuePendingReason('track_ended');
        }

        if (pendingReason) {
          const nextReason = pendingReason;
          pendingReason = null;
          if (totalPasses >= MAX_MIC_RECOVERY_PASSES) {
            if (!isAudioStreamLive(currentStream)) {
              failRecovery(
                new Error('Microphone recovery exceeded retry limit.'),
                nextReason,
              );
            }
            return;
          }
          activeReason = nextReason;
        }
      }
    } finally {
      recovering = false;
    }
  };

  const onDeviceChange = () => {
    if (disposed || !options.isActive()) return;
    clearDeviceChangeTimer();
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = null;
      if (disposed || !options.isActive()) return;
      void recover('devicechange');
    }, debounceMs);
  };

  attachTrackEnded(currentStream);
  if (mediaDevices && typeof mediaDevices.addEventListener === 'function') {
    try {
      mediaDevices.addEventListener('devicechange', onDeviceChange);
    } catch {
      // Ignore
    }
  }
  if (!isAudioStreamLive(currentStream) && options.isActive()) {
    void recover('track_ended');
  }

  return cleanup;
}

class Hi0LivePcmPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._capacity = Math.max(48000 * 16, Math.round(sampleRate * 16));
    this._ring = new Float32Array(this._capacity);
    this._readIdx = 0;
    this._writeIdx = 0;
    this._buffered = 0;
    this._playing = false;
    // Adaptive jitter cushion: 140ms baseline (3,360 samples @ 24 kHz) absorbs cross-region
    // WebSocket packet jitter with zero underrun dropouts, expanding up to 240ms on harsh stalls.
    this._minStartThreshold = Math.max(256, Math.round(sampleRate * 0.14));
    this._maxStartThreshold = Math.max(this._minStartThreshold, Math.round(sampleRate * 0.24));
    this._startThreshold = this._minStartThreshold;
    this._emptyQuanta = 0;
    this._underrunGraceQuanta = Math.max(12, Math.round((sampleRate * 0.22) / 128));
    this._pendingStartQuanta = 0;
    // Short single-word replies (<140ms total) still flush automatically after 160ms max wait.
    this._startWaitQuanta = Math.max(8, Math.round((sampleRate * 0.16) / 128));
    this._fadeInSamples = Math.max(64, Math.round(sampleRate * 0.005));
    this._resumeFadeInSamples = Math.max(32, Math.round(sampleRate * 0.0015));
    this._activeFadeInSamples = this._fadeInSamples;
    this._fadeInPos = 0;
    this._fadeOutRemaining = 0;
    // Smooth 15ms click-free fade-out on barge-in / `output.interrupted` flush
    this._fadeOutTotal = Math.max(64, Math.round(sampleRate * 0.015));
    this._underrunRampSamples = Math.max(32, Math.round(sampleRate * 0.002));
    this._underrunRampRemaining = 0;
    this._underrunStartSample = 0;
    this._inUnderrun = false;
    this._underrunCount = 0;
    this._cleanTurnQuanta = 0;
    this._lastSample = 0;
    // Post telemetry at 4Hz (250ms) instead of 20Hz to minimize audio-thread structured-clone overhead.
    this._metricsIntervalQuanta = Math.max(16, Math.round((sampleRate * 0.25) / 128));
    this._metricsCounter = 0;

    // Phase-continuous streaming linear resampler state across chunk boundaries
    this._resampleInRate = 0;
    this._resampleHasPrev = false;
    this._resamplePrevSample = 0;
    this._resamplePhase = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'flush') {
        this._readIdx = 0;
        this._writeIdx = 0;
        this._buffered = 0;
        this._emptyQuanta = 0;
        this._pendingStartQuanta = 0;
        this._inUnderrun = false;
        this._underrunRampRemaining = 0;
        this._startThreshold = this._minStartThreshold;
        this._resetResampler();
        if (this._playing) {
          this._fadeOutRemaining = this._fadeOutTotal;
          this._playing = false;
          this.port.postMessage({
            type: 'state',
            playing: false,
            bufferedMs: 0,
            underrunCount: this._underrunCount,
          });
        }
        return;
      }
      if (msg.type === 'pcm' && msg.samples instanceof Float32Array) {
        const src = msg.samples;
        const inRate =
          typeof msg.sampleRateHz === 'number' && msg.sampleRateHz >= 8000
            ? msg.sampleRateHz
            : 24000;
        this._enqueueResampled(src, inRate);
      }
    };
  }

  _resetResampler() {
    this._resampleInRate = 0;
    this._resampleHasPrev = false;
    this._resamplePrevSample = 0;
    this._resamplePhase = 0;
  }

  _enqueueResampled(src, inRate) {
    if (src.length === 0) return;
    if (!this._playing && this._buffered === 0 && !this._resampleHasPrev) {
      let peak = 0;
      for (let i = 0; i < src.length; i += 1) {
        const a = Math.abs(src[i]);
        if (a > peak) peak = a;
      }
      // Drop ONLY pure digital-zero idle silence frames streamed before voice onset
      // (never drop quiet consonants or mid-speech pauses once speech has begun).
      if (peak < 0.0003) {
        return;
      }
    }

    if (inRate === sampleRate) {
      this._resetResampler();
      this._pushSamples(src);
      return;
    }

    if (this._resampleInRate !== inRate) {
      this._resampleInRate = inRate;
      this._resampleHasPrev = false;
      this._resamplePrevSample = 0;
      this._resamplePhase = 0;
    }

    const ratio = inRate / sampleRate;
    const basePhase = this._resampleHasPrev ? this._resamplePhase : 0;
    const limit = src.length - 1;

    if (basePhase < limit) {
      // Zero-allocation in-place linear resampling directly into the ring buffer.
      const cap = this._capacity;
      const ring = this._ring;
      let writeIdx = this._writeIdx;
      let readIdx = this._readIdx;
      let buffered = this._buffered;
      let outCount = 0;
      let pos = basePhase;
      while (pos < limit) {
        let sample;
        if (pos < 0) {
          const frac = pos + 1;
          const s0 = this._resamplePrevSample;
          sample = s0 + (src[0] - s0) * frac;
        } else {
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = src[idx];
          sample = s0 + (src[idx + 1] - s0) * frac;
        }
        ring[writeIdx] = sample;
        writeIdx += 1;
        if (writeIdx >= cap) writeIdx = 0;
        if (buffered < cap) {
          buffered += 1;
        } else {
          readIdx += 1;
          if (readIdx >= cap) readIdx = 0;
        }
        outCount += 1;
        pos = basePhase + outCount * ratio;
      }
      this._writeIdx = writeIdx;
      this._readIdx = readIdx;
      this._buffered = buffered;
      this._resamplePhase = pos - src.length;
      this._resamplePrevSample = src[limit];
      this._resampleHasPrev = true;
    } else {
      this._resamplePhase = basePhase - src.length;
      this._resamplePrevSample = src[limit];
      this._resampleHasPrev = true;
    }
  }

  _pushSamples(samples) {
    const cap = this._capacity;
    const len = samples.length;
    if (len >= cap) {
      const start = len - cap;
      this._ring.set(samples.subarray(start), 0);
      this._readIdx = 0;
      this._writeIdx = 0;
      this._buffered = cap;
      return;
    }
    const overflow = this._buffered + len - cap;
    if (overflow > 0) {
      this._readIdx = (this._readIdx + overflow) % cap;
      this._buffered -= overflow;
    }
    const firstPart = Math.min(len, cap - this._writeIdx);
    this._ring.set(samples.subarray(0, firstPart), this._writeIdx);
    if (firstPart < len) {
      this._ring.set(samples.subarray(firstPart), 0);
    }
    this._writeIdx = (this._writeIdx + len) % cap;
    this._buffered += len;
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const frames = out.length;

    if (!this._playing) {
      if (this._buffered >= this._startThreshold) {
        this._playing = true;
        this._emptyQuanta = 0;
        this._pendingStartQuanta = 0;
        this._inUnderrun = false;
        this._underrunRampRemaining = 0;
        this._activeFadeInSamples = this._fadeInSamples;
        this._fadeInPos = 0;
        this._fadeOutRemaining = 0;
        this.port.postMessage({
          type: 'state',
          playing: true,
          bufferedMs: Math.round((this._buffered / sampleRate) * 1000),
          underrunCount: this._underrunCount,
        });
      } else if (this._buffered > 0) {
        this._pendingStartQuanta += 1;
        if (this._pendingStartQuanta >= this._startWaitQuanta) {
          this._playing = true;
          this._emptyQuanta = 0;
          this._pendingStartQuanta = 0;
          this._inUnderrun = false;
          this._underrunRampRemaining = 0;
          this._activeFadeInSamples = this._fadeInSamples;
          this._fadeInPos = 0;
          this._fadeOutRemaining = 0;
          this.port.postMessage({
            type: 'state',
            playing: true,
            bufferedMs: Math.round((this._buffered / sampleRate) * 1000),
            underrunCount: this._underrunCount,
          });
        }
      } else {
        this._pendingStartQuanta = 0;
      }
    }

    if (!this._playing) {
      if (this._fadeOutRemaining > 0) {
        for (let i = 0; i < frames; i += 1) {
          if (this._fadeOutRemaining > 0) {
            const gain = this._fadeOutRemaining / this._fadeOutTotal;
            out[i] = this._lastSample * gain;
            this._fadeOutRemaining -= 1;
          } else {
            out[i] = 0;
            this._lastSample = 0;
          }
        }
      } else {
        out.fill(0);
      }
      return true;
    }

    const cap = this._capacity;
    let i = 0;
    if (this._buffered > 0 && this._inUnderrun) {
      // Smoothly cross-fade back in (1.5ms) after a network stall underrun so recovery has zero click.
      this._inUnderrun = false;
      this._underrunRampRemaining = 0;
      this._activeFadeInSamples = this._resumeFadeInSamples;
      this._fadeInPos = 0;
    }

    while (i < frames && this._buffered > 0) {
      let s = this._ring[this._readIdx];
      this._readIdx = (this._readIdx + 1) % cap;
      this._buffered -= 1;
      if (this._fadeInPos < this._activeFadeInSamples) {
        s *= this._fadeInPos / this._activeFadeInSamples;
        this._fadeInPos += 1;
      }
      out[i] = s;
      this._lastSample = s;
      i += 1;
    }

    if (i === frames) {
      this._emptyQuanta = 0;
      this._cleanTurnQuanta += 1;
      this._metricsCounter += 1;
      if (this._metricsCounter >= this._metricsIntervalQuanta) {
        this._metricsCounter = 0;
        this.port.postMessage({
          type: 'metrics',
          bufferedMs: Math.round((this._buffered / sampleRate) * 1000),
          underrunCount: this._underrunCount,
        });
      }
      return true;
    }

    // Partial or full underrun within this render quantum: ramp smoothly to zero and bump
    // `_startThreshold` so if the underrun persists past `_underrunGraceQuanta`, playback
    // cleanly re-enters Prebuffer while tiny <25ms trailing tails still drain smoothly.
    if (!this._inUnderrun) {
      this._inUnderrun = true;
      this._underrunCount += 1;
      this._underrunStartSample = this._lastSample;
      this._underrunRampRemaining = this._underrunRampSamples;
      this._startThreshold = Math.min(
        this._maxStartThreshold,
        this._startThreshold + Math.round(sampleRate * 0.03),
      );
    }

    for (let j = i; j < frames; j += 1) {
      if (this._underrunRampRemaining > 0) {
        const gain = (this._underrunRampRemaining - 1) / this._underrunRampSamples;
        const faded = this._underrunStartSample * gain;
        out[j] = Math.abs(faded) < 1e-6 ? 0 : faded;
        this._lastSample = out[j];
        this._underrunRampRemaining -= 1;
      } else {
        out[j] = 0;
        this._lastSample = 0;
      }
    }

    if (i === 0) {
      this._emptyQuanta += 1;
      if (this._emptyQuanta >= this._underrunGraceQuanta) {
        this._playing = false;
        this._emptyQuanta = 0;
        this._inUnderrun = false;
        this._underrunRampRemaining = 0;
        this._metricsCounter = 0;
        this._resetResampler();
        // Gently decay adaptive threshold back toward baseline after clean turns
        if (this._cleanTurnQuanta > 60 && this._startThreshold > this._minStartThreshold) {
          this._startThreshold = Math.max(
            this._minStartThreshold,
            this._startThreshold - Math.round(sampleRate * 0.015),
          );
        }
        this._cleanTurnQuanta = 0;
        this.port.postMessage({
          type: 'state',
          playing: false,
          bufferedMs: 0,
          underrunCount: this._underrunCount,
        });
      }
    } else {
      this._emptyQuanta = 0;
    }
    return true;
  }
}

registerProcessor('hi0-live-pcm-player', Hi0LivePcmPlayerProcessor);

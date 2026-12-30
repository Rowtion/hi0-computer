class Hi0LivePcmPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._capacity = Math.max(48000 * 16, Math.round(sampleRate * 16));
    this._ring = new Float32Array(this._capacity);
    this._readIdx = 0;
    this._writeIdx = 0;
    this._buffered = 0;
    this._playing = false;
    this._minStartThreshold = Math.max(256, Math.round(sampleRate * 0.14));
    this._maxStartThreshold = Math.max(this._minStartThreshold, Math.round(sampleRate * 0.24));
    this._startThreshold = this._minStartThreshold;
    this._adaptiveStep = Math.max(128, Math.round(sampleRate * 0.02));
    this._cleanQuantaStreak = 0;
    this._emptyQuanta = 0;
    this._underrunGraceQuanta = Math.max(4, Math.round((sampleRate * 0.04) / 128));
    this._pendingStartQuanta = 0;
    this._startWaitQuanta = Math.max(4, Math.round((sampleRate * 0.16) / 128));
    this._fadeInSamples = Math.max(64, Math.round(sampleRate * 0.006));
    this._fadeInPos = 0;
    this._fadeOutRemaining = 0;
    this._fadeOutTotal = Math.max(64, Math.round(sampleRate * 0.008));
    this._lastSample = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'flush') {
        this._readIdx = 0;
        this._writeIdx = 0;
        this._buffered = 0;
        this._emptyQuanta = 0;
        this._pendingStartQuanta = 0;
        this._cleanQuantaStreak = 0;
        if (this._playing) {
          this._fadeOutRemaining = this._fadeOutTotal;
          this._playing = false;
          this.port.postMessage({ type: 'state', playing: false });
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

  _enqueueResampled(src, inRate) {
    if (src.length === 0) return;
    if (inRate === sampleRate) {
      this._pushSamples(src);
      return;
    }
    const ratio = inRate / sampleRate;
    const outLen = Math.max(1, Math.round(src.length / ratio));
    const resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = src[Math.min(idx, src.length - 1)] || 0;
      const s1 = src[Math.min(idx + 1, src.length - 1)] || s0;
      resampled[i] = s0 + (s1 - s0) * frac;
    }
    this._pushSamples(resampled);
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
        this._cleanQuantaStreak = 0;
        this._fadeInPos = 0;
        this._fadeOutRemaining = 0;
        this.port.postMessage({ type: 'state', playing: true });
      } else if (this._buffered > 0) {
        this._pendingStartQuanta += 1;
        if (this._pendingStartQuanta >= this._startWaitQuanta) {
          this._playing = true;
          this._emptyQuanta = 0;
          this._pendingStartQuanta = 0;
          this._fadeInPos = 0;
          this._fadeOutRemaining = 0;
          this.port.postMessage({ type: 'state', playing: true });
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
    while (i < frames && this._buffered > 0) {
      let s = this._ring[this._readIdx];
      this._readIdx = (this._readIdx + 1) % cap;
      this._buffered -= 1;
      if (this._fadeInPos < this._fadeInSamples) {
        s *= this._fadeInPos / this._fadeInSamples;
        this._fadeInPos += 1;
      }
      out[i] = s;
      this._lastSample = s;
      i += 1;
    }

    if (i > 0) {
      this._emptyQuanta = 0;
      if (i === frames) {
        this._cleanQuantaStreak += 1;
        if (this._cleanQuantaStreak >= 150 && this._startThreshold > this._minStartThreshold) {
          this._startThreshold = Math.max(
            this._minStartThreshold,
            this._startThreshold - this._adaptiveStep,
          );
          this._cleanQuantaStreak = 0;
        }
      } else {
        this._cleanQuantaStreak = 0;
        for (let j = i; j < frames; j += 1) {
          this._lastSample *= 0.85;
          out[j] = Math.abs(this._lastSample) < 1e-5 ? 0 : this._lastSample;
        }
      }
    } else {
      this._cleanQuantaStreak = 0;
      for (let j = 0; j < frames; j += 1) {
        this._lastSample *= 0.85;
        out[j] = Math.abs(this._lastSample) < 1e-5 ? 0 : this._lastSample;
      }
      this._emptyQuanta += 1;
      if (this._emptyQuanta >= this._underrunGraceQuanta) {
        this._playing = false;
        this._emptyQuanta = 0;
        this._startThreshold = Math.min(
          this._maxStartThreshold,
          this._startThreshold + this._adaptiveStep,
        );
        this.port.postMessage({ type: 'state', playing: false });
      }
    }
    return true;
  }
}

registerProcessor('hi0-live-pcm-player', Hi0LivePcmPlayerProcessor);

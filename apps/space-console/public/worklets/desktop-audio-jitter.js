/**
 * AudioWorkletProcessor implementing a low-latency stereo jitter ring buffer.
 * Target buffer cushion: 40 ms (1920 frames @ 48 kHz); max cap: 140 ms (6720 frames)
 * so end-to-end playback stays strictly under 150 ms without runaway drift.
 */
class Hi0JitterBufferProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Scale ring capacity and jitter thresholds dynamically from actual hardware `sampleRate`
    // (supports 44.1 kHz, 48 kHz, and 96 kHz audio interfaces without drift or premature clamping).
    const rate = typeof sampleRate === 'number' && sampleRate >= 8000 ? sampleRate : 48000;
    this.capacity = Math.max(4096, Math.round(rate * 0.2)); // 200 ms
    this.targetFrames = Math.max(256, Math.round(rate * 0.04)); // 40 ms cushion
    this.maxFrames = Math.max(this.targetFrames * 2, Math.round(rate * 0.14)); // 140 ms cap
    this.fadeRampSamples = Math.max(32, Math.round(rate * 0.002)); // 2 ms click-free underrun ramp
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.primed = false;
    this.lastL = 0;
    this.lastR = 0;
    this.underrunRampRemaining = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'reset') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.primed = false;
        this.lastL = 0;
        this.lastR = 0;
        this.underrunRampRemaining = 0;
        return;
      }
      if (msg.type === 'pcm' && msg.left && msg.right) {
        const l = msg.left;
        const r = msg.right;
        const count = Math.min(l.length, r.length);
        for (let i = 0; i < count; i++) {
          this.left[this.writeIdx] = l[i];
          this.right[this.writeIdx] = r[i];
          this.writeIdx = (this.writeIdx + 1) % this.capacity;
        }
        this.available = Math.min(this.capacity, this.available + count);
        if (this.available > this.maxFrames) {
          const drop = this.available - this.targetFrames;
          this.readIdx = (this.readIdx + drop) % this.capacity;
          this.available -= drop;
        }
        if (!this.primed && this.available >= this.targetFrames) {
          this.primed = true;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;

    if (!this.primed || this.available < n) {
      if (this.primed && (Math.abs(this.lastL) > 1e-6 || Math.abs(this.lastR) > 1e-6)) {
        this.underrunRampRemaining = this.fadeRampSamples;
      }
      if (this.underrunRampRemaining > 0) {
        for (let i = 0; i < n; i++) {
          if (this.underrunRampRemaining > 0) {
            const gain = (this.underrunRampRemaining - 1) / this.fadeRampSamples;
            outL[i] = this.lastL * gain;
            if (outR !== outL) outR[i] = this.lastR * gain;
            this.underrunRampRemaining -= 1;
          } else {
            outL[i] = 0;
            if (outR !== outL) outR[i] = 0;
          }
        }
        if (this.underrunRampRemaining === 0) {
          this.lastL = 0;
          this.lastR = 0;
        }
      } else {
        outL.fill(0);
        if (outR !== outL) outR.fill(0);
      }
      if (this.available === 0) this.primed = false;
      return true;
    }

    this.underrunRampRemaining = 0;
    for (let i = 0; i < n; i++) {
      const l = this.left[this.readIdx];
      const r = this.right[this.readIdx];
      outL[i] = l;
      if (outR !== outL) outR[i] = r;
      this.lastL = l;
      this.lastR = r;
      this.readIdx = (this.readIdx + 1) % this.capacity;
    }
    this.available -= n;
    return true;
  }
}

registerProcessor('hi0-jitter-buffer', Hi0JitterBufferProcessor);

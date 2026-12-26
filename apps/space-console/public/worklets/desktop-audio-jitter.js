/**
 * AudioWorkletProcessor implementing a low-latency stereo jitter ring buffer.
 * Target buffer cushion: 40 ms (1920 frames @ 48 kHz); max cap: 140 ms (6720 frames)
 * so end-to-end playback stays strictly under 150 ms without runaway drift.
 */
class Hi0JitterBufferProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 9600; // 200 ms @ 48 kHz
    this.targetFrames = 1920; // 40 ms cushion
    this.maxFrames = 6720; // 140 ms cap
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;
    this.primed = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'reset') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.primed = false;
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
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      if (this.available === 0) this.primed = false;
      return true;
    }

    for (let i = 0; i < n; i++) {
      outL[i] = this.left[this.readIdx];
      if (outR !== outL) outR[i] = this.right[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
    }
    this.available -= n;
    return true;
  }
}

registerProcessor('hi0-jitter-buffer', Hi0JitterBufferProcessor);

class Hi0LiveMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._frameSamples = 320; // 20ms @ 16kHz = 640 bytes Int16LE
    this._outQueue = new Int16Array(this._frameSamples);
    this._outIndex = 0;
    this._sumSq = 0;
    this._phase = 0;
    this._prevSample = 0;
    this._hasPrev = false;
  }

  _emitSample(sample) {
    const clamped = Math.max(-1, Math.min(1, sample));
    this._sumSq += clamped * clamped;
    this._outQueue[this._outIndex] = clamped < 0
      ? Math.round(clamped * 32768)
      : Math.round(clamped * 32767);
    this._outIndex += 1;
    if (this._outIndex >= this._frameSamples) {
      const chunk = this._outQueue.slice(0);
      const rms = Math.sqrt(this._sumSq / this._frameSamples);
      this.port.postMessage({ pcmBuffer: chunk.buffer, rms }, [chunk.buffer]);
      this._outIndex = 0;
      this._sumSq = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }
    const channel = input[0];
    const len = channel.length;

    if (sampleRate === this._targetRate) {
      for (let i = 0; i < len; i += 1) {
        this._emitSample(channel[i]);
      }
      this._prevSample = channel[len - 1];
      this._hasPrev = true;
      return true;
    }

    const ratio = sampleRate / this._targetRate;
    while (this._phase <= len - 1) {
      const idx = Math.floor(this._phase);
      const frac = this._phase - idx;
      const s0 = idx < 0
        ? (this._hasPrev ? this._prevSample : channel[0])
        : channel[idx];
      const s1 = idx + 1 < len ? channel[idx + 1] : s0;
      this._emitSample(s0 + (s1 - s0) * frac);
      this._phase += ratio;
    }
    this._prevSample = channel[len - 1];
    this._hasPrev = true;
    this._phase -= len;
    return true;
  }
}

registerProcessor('hi0-live-mic-capture', Hi0LiveMicCaptureProcessor);

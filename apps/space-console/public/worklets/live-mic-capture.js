class Hi0LiveMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._frameSamples = 320; // 20ms @ 16kHz = 640 bytes Int16LE
    this._outQueue = new Int16Array(this._frameSamples);
    this._outIndex = 0;
    this._inAccum = 0;
    this._inCount = 0;
    this._phase = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }
    const channel = input[0];
    const ratio = sampleRate / this._targetRate;
    let sumSq = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const s = channel[i];
      sumSq += s * s;
      this._inAccum += s;
      this._inCount += 1;
      this._phase += 1;
      if (this._phase >= ratio) {
        this._phase -= ratio;
        const avg = this._inCount > 0 ? this._inAccum / this._inCount : s;
        this._inAccum = 0;
        this._inCount = 0;
        const clamped = Math.max(-1, Math.min(1, avg));
        this._outQueue[this._outIndex] = clamped < 0
          ? Math.round(clamped * 32768)
          : Math.round(clamped * 32767);
        this._outIndex += 1;
        if (this._outIndex >= this._frameSamples) {
          const chunk = this._outQueue.slice(0);
          const rms = Math.sqrt(sumSq / Math.max(1, i + 1));
          this.port.postMessage({ pcmBuffer: chunk.buffer, rms }, [chunk.buffer]);
          this._outIndex = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('hi0-live-mic-capture', Hi0LiveMicCaptureProcessor);

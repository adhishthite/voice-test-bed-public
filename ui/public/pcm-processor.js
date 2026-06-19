// pcm-processor.js — AudioWorklet that downsamples mic audio to the Live API's
// required 16 kHz mono 16-bit PCM and ships it to the main thread.
//
// This file is plain JavaScript by necessity: AudioWorklet code runs in a
// separate realm that cannot import the app's TS modules (see AGENTS.md).
//
// Per posted message: { type: "pcm", buffer: ArrayBuffer<int16 LE>, rms: number }
//   - buffer : raw little-endian 16-bit PCM at `targetRate` (default 16000)
//   - rms    : normalized 0..1 loudness of the chunk, for the level meter

class PCMProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    // currentTime/sampleRate are globals inside the AudioWorklet scope.
    this.inputRate = sampleRate;
    this.ratio = this.inputRate / this.targetRate;
    // Carry the fractional read position across render quanta so resampling
    // stays phase-continuous (no clicks between 128-sample blocks).
    this.readPos = 0;
    this.tail = new Float32Array(0);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel || channel.length === 0) return true;

    // Prepend leftover samples from the previous quantum.
    let buf;
    if (this.tail.length) {
      buf = new Float32Array(this.tail.length + channel.length);
      buf.set(this.tail, 0);
      buf.set(channel, this.tail.length);
    } else {
      buf = channel;
    }

    // Linear-interpolation downsample to the target rate.
    const out = [];
    let pos = this.readPos;
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      out.push(buf[i] * (1 - frac) + buf[i + 1] * frac);
      pos += this.ratio;
    }

    // Stash the unconsumed tail and remember sub-sample phase.
    const consumed = Math.floor(pos);
    this.tail = buf.subarray(Math.min(consumed, buf.length));
    this.readPos = pos - consumed;

    if (out.length === 0) return true;

    // Float [-1,1] -> int16 LE, while accumulating RMS for the meter.
    const pcm = new Int16Array(out.length);
    let sumSq = 0;
    for (let i = 0; i < out.length; i++) {
      let s = out[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      sumSq += s * s;
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const rms = Math.sqrt(sumSq / out.length);

    this.port.postMessage({ type: "pcm", buffer: pcm.buffer, rms }, [pcm.buffer]);
    return true;
  }
}

registerProcessor("pcm-processor", PCMProcessor);

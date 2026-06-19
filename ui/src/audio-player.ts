// Streaming PCM playback. Receives raw little-endian 16-bit PCM bytes at a
// fixed sample rate (24kHz for Gemini output, 16kHz for original-user audio
// during replay), schedules them on the AudioContext timeline so they play
// gap-free.
//
// Call `playPCM(arrayBuffer)` per chunk. Call `interrupt()` to flush the
// queue (e.g. when the model says "interrupted").

export class StreamingPCMPlayer {
  private sampleRate: number;
  private ctx: AudioContext | null;
  private nextStartTime: number;
  private sources: Set<AudioBufferSourceNode>;
  private analyser: AnalyserNode | null;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.ctx = null;
    this.nextStartTime = 0;
    this.sources = new Set();
    this.analyser = null;
  }

  _ensureCtx() {
    if (!this.ctx) {
      // The output context can run at any rate; AudioBufferSourceNode handles
      // resampling automatically because we declare the buffer's own rate.
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      this.ctx = new AudioContextClass();
      // Tap the output so the oscilloscope can render the agent's voice.
      // Inserting an analyser between sources and destination does not alter
      // the timeline — playback stays gapless.
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.78;
      this.analyser.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  /** Time-domain tap of the agent's output, or null before playback starts. */
  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  playPCM(arrayBuffer: ArrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength === 0) return;
    const ctx = this._ensureCtx();
    const int16 = new Int16Array(arrayBuffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

    const buf = ctx.createBuffer(1, float32.length, this.sampleRate);
    buf.getChannelData(0).set(float32);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser ?? ctx.destination);

    const now = ctx.currentTime;
    const start = Math.max(now, this.nextStartTime);
    src.start(start);
    this.nextStartTime = start + buf.duration;

    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  interrupt() {
    // Stop all queued sources and reset the scheduling clock.
    for (const s of this.sources) {
      try {
        s.stop();
      } catch (_) {}
    }
    this.sources.clear();
    this.nextStartTime = this.ctx ? this.ctx.currentTime : 0;
  }

  async close() {
    this.interrupt();
    this.analyser = null;
    if (this.ctx) {
      try {
        await this.ctx.close();
      } catch (_) {}
      this.ctx = null;
    }
  }
}

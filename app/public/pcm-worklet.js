/**
 * Meetmax audio worklet: turns the two live inputs (0 = microphone, 1 = system audio) into
 * interleaved 16 kHz stereo PCM16 and posts one buffer per 32 ms. Runs on the audio thread, so a
 * busy React render never delays a sample; the old ScriptProcessor ran on the main thread with
 * 4096-sample buffers (256 ms each).
 *
 * Every sample is kept, even when one side is silent: the two channels stay time-aligned, which
 * is what lets the main process label who said what.
 */
const BATCH = 512; // 32 ms at 16 kHz

class MeetmaxPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mic = new Float32Array(BATCH);
    this.system = new Float32Array(BATCH);
    this.filled = 0;
  }

  process(inputs) {
    const mic = inputs[0] && inputs[0].length ? inputs[0][0] : null;
    const system = inputs[1] && inputs[1].length ? inputs[1][0] : null;
    const frames = mic ? mic.length : system ? system.length : 128;

    for (let i = 0; i < frames; i++) {
      this.mic[this.filled] = mic ? mic[i] : 0;
      this.system[this.filled] = system ? system[i] : 0;
      if (++this.filled === BATCH) {
        const pcm = new Int16Array(BATCH * 2);
        for (let j = 0; j < BATCH; j++) {
          const a = Math.max(-1, Math.min(1, this.mic[j]));
          const b = Math.max(-1, Math.min(1, this.system[j]));
          pcm[2 * j] = a < 0 ? a * 0x8000 : a * 0x7fff;
          pcm[2 * j + 1] = b < 0 ? b * 0x8000 : b * 0x7fff;
        }
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("meetmax-pcm", MeetmaxPcm);

// 按 ~1440 样本（约 30ms @ 48kHz）在 AudioWorklet 线程内聚合后再回传主线程，
// 将主线程 postMessage 与 Int16 交错分配频率从 375 次/秒降至 ~33 次/秒。
const FLUSH_THRESHOLD = 1440;

class VoiceKitchenCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf0 = new Float32Array(FLUSH_THRESHOLD + 256);
    this._buf1 = new Float32Array(FLUSH_THRESHOLD + 256);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const src0 = input[0];
      const len = src0 ? src0.length : 128;
      if (this._offset + len > this._buf0.length) {
        this._flush();
      }
      if (src0) {
        this._buf0.set(src0, this._offset);
      } else {
        this._buf0.fill(0, this._offset, this._offset + len);
      }
      const src1 = input[1];
      if (src1 && src1.length === len) {
        this._buf1.set(src1, this._offset);
      } else {
        this._buf1.fill(0, this._offset, this._offset + len);
      }
      this._offset += len;
      if (this._offset >= FLUSH_THRESHOLD) {
        this._flush();
      }
    }
    return true;
  }

  _flush() {
    if (this._offset === 0) return;
    const ch0 = this._buf0.slice(0, this._offset);
    const ch1 = this._buf1.slice(0, this._offset);
    this._offset = 0;
    this.port.postMessage({ ch0, ch1 }, [ch0.buffer, ch1.buffer]);
  }
}

registerProcessor('voice-kitchen-capture-processor', VoiceKitchenCaptureProcessor);

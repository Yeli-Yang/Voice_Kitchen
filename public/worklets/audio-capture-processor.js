class VoiceKitchenCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const ch0 = input[0] ? new Float32Array(input[0]) : new Float32Array(128);
      const ch1 = input[1] ? new Float32Array(input[1]) : new Float32Array(ch0.length);
      this.port.postMessage({ ch0, ch1 }, [ch0.buffer, ch1.buffer]);
    }
    return true;
  }
}

registerProcessor('voice-kitchen-capture-processor', VoiceKitchenCaptureProcessor);

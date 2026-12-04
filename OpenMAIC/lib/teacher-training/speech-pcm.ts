/** Decode RIFF PCM16 WAV and resample to the existing gateway's mono 24 kHz wire format. */
export function speechWavToPCM(input: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, size: number) => String.fromCharCode(...bytes.slice(at, at + size));
  if (bytes.length < 44 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE')
    throw new Error('课堂语音需要 PCM16 WAV 音频。');
  let rate = 0,
    channels = 0,
    data: Uint8Array | undefined;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const declaredSize = view.getUint32(at + 4, true);
    const start = at + 8;
    // Captured Qwen3 TTS WAVs use this paired streaming length placeholder,
    // even after the HTTP download has completed. Only this known header pair
    // may consume the remaining bytes; finite/truncated WAVs still fail below.
    const qwenStreamingData =
      ascii(at, 4) === 'data' &&
      declaredSize === 0x7fffff9b &&
      view.getUint32(4, true) === 0x7fffffbf;
    const size = qwenStreamingData ? bytes.length - start : declaredSize;
    if (start + size > bytes.length) throw new Error('语音文件不完整。');
    if (ascii(at, 4) === 'fmt ') {
      if (size < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 14, true) !== 16)
        throw new Error('语音文件编码不受支持。');
      channels = view.getUint16(start + 2, true);
      rate = view.getUint32(start + 4, true);
    }
    if (ascii(at, 4) === 'data') data = bytes.slice(start, start + size);
    at = start + size + (size % 2);
  }
  if (
    !data?.length ||
    ![1, 2].includes(channels) ||
    rate < 8000 ||
    rate > 96000 ||
    data.length % (channels * 2)
  )
    throw new Error('语音文件参数无效。');
  const source = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = data.length / (channels * 2);
  const length = Math.round((count * 24000) / rate);
  if (length > 24000 * 25) throw new Error('单句语音过长，请缩短学生回答。');
  const output = new Uint8Array(length * 2);
  const target = new DataView(output.buffer);
  const sample = (i: number) => {
    let sum = 0;
    for (let c = 0; c < channels; c++)
      sum += source.getInt16(Math.min(count - 1, i) * channels * 2 + c * 2, true);
    return sum / channels;
  };
  for (let i = 0; i < length; i++) {
    const position = (i * rate) / 24000,
      left = Math.floor(position),
      weight = position - left;
    target.setInt16(
      i * 2,
      Math.round(sample(left) * (1 - weight) + sample(left + 1) * weight),
      true,
    );
  }
  return output;
}

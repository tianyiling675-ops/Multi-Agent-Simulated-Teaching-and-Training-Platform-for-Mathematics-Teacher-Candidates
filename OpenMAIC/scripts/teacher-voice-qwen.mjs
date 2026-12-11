// Only the protocol adapter knows the provider's field names and audio rates.
export const qwenVoiceAdapter = {
  capabilities: {
    streamingInput: true,
    streamingOutput: true,
    turnDetection: 'semantic_vad',
    // Requires a real endpoint probe before application-controlled generation.
    autonomousSpeechVerified: false,
  },
  configure(instructions, voice, mode = 'semantic_vad', silenceDurationMs = 500) {
    return {
      type: 'session.update',
      session: {
        instructions,
        modalities: ['text', 'audio'],
        audio: {
          input: { format: { type: 'pcm', sample_rate: 16_000 } },
          output: { format: { type: 'pcm', sample_rate: 24_000 }, voice },
        },
        input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
        turn_detection:
          mode === 'manual'
            ? null
            : { type: 'semantic_vad', silence_duration_ms: silenceDurationMs },
      },
    };
  },
  append(data) {
    return { type: 'input_audio_buffer.append', audio: data.toString('base64') };
  },
  text(text) {
    return {
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    };
  },
  cancel() {
    return { type: 'response.cancel' };
  },
  commit() {
    return { type: 'input_audio_buffer.commit' };
  },
  generate() {
    return { type: 'response.create' };
  },
};

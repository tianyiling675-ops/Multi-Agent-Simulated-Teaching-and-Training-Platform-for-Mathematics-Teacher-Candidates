'use client';

import { DEFAULT_TTS_VOICES, TTS_PROVIDERS, resolveTTSModelForVoice } from '@/lib/audio/constants';
import { isTTSProviderEnabled } from '@/lib/audio/provider-enablement';
import { playBrowserTTSPreview } from '@/lib/audio/browser-tts-preview';
import type { TTSProviderId } from '@/lib/audio/types';
import { mathToSpeech } from './math-speech';
import type { SettingsState } from '@/lib/store/settings';

export type StudentSpeechOptions = {
  providerId: TTSProviderId;
  modelId?: string;
  voice: string;
  speed: number;
  volume: number;
  muted: boolean;
  apiKey?: string;
  baseUrl?: string;
  providerOptions?: Record<string, unknown>;
};

export function studentSpeechOptions(
  settings: Pick<
    SettingsState,
    'ttsProviderId' | 'ttsProvidersConfig' | 'ttsVoice' | 'ttsSpeed' | 'ttsVolume' | 'ttsMuted'
  >,
): StudentSpeechOptions {
  const providerId = settings.ttsProviderId;
  const config = settings.ttsProvidersConfig[providerId];
  if (!isTTSProviderEnabled(providerId, config)) {
    throw new Error('请在“语音合成”中配置并启用语音服务，选择音色后再开启学生朗读。');
  }
  const provider = TTS_PROVIDERS[providerId as keyof typeof TTS_PROVIDERS];
  const defaults: Partial<Record<TTSProviderId, string>> = DEFAULT_TTS_VOICES;
  const voice = settings.ttsVoice || defaults[providerId] || 'default';
  return {
    providerId,
    voice,
    modelId: resolveTTSModelForVoice(
      providerId,
      voice,
      config?.modelId || provider?.defaultModelId,
    ),
    speed: settings.ttsSpeed,
    volume: settings.ttsVolume,
    muted: settings.ttsMuted,
    // Managed credentials stay on the server, even if the browser retains old BYOK settings.
    ...(!config?.isServerConfigured && {
      apiKey: config?.apiKey || undefined,
      baseUrl: config?.baseUrl || config?.customDefaultBaseUrl || undefined,
    }),
    providerOptions: config?.providerOptions,
  };
}

export function isStudentSpeechCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export type PreparedStudentSpeech = {
  text: string;
  options: StudentSpeechOptions;
  bytes?: Uint8Array;
  format?: string;
};

export async function prepareStudentSpeech(
  text: string,
  options: StudentSpeechOptions,
  signal: AbortSignal,
): Promise<PreparedStudentSpeech> {
  signal.throwIfAborted();
  const spoken = mathToSpeech(text);
  const result: PreparedStudentSpeech = { text: spoken, options };
  if (
    !spoken ||
    options.muted ||
    options.volume <= 0 ||
    options.providerId === 'browser-native-tts'
  )
    return result;
  const response = await fetch('/api/generate/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
    body: JSON.stringify({
      text: spoken,
      audioId: `training_${crypto.randomUUID()}`,
      ttsProviderId: options.providerId,
      ttsModelId: options.modelId,
      ttsVoice: options.voice,
      ttsSpeed: options.speed,
      ...(options.apiKey && { ttsApiKey: options.apiKey }),
      ...(options.baseUrl && { ttsBaseUrl: options.baseUrl }),
      ...(options.providerOptions && { ttsProviderOptions: options.providerOptions }),
    }),
  });
  const audio = await response.json();
  signal.throwIfAborted();
  if (!response.ok || typeof audio.base64 !== 'string' || !audio.base64)
    throw new Error('语音合成失败，请检查语音设置、凭据和服务额度。');
  result.bytes = Uint8Array.from(atob(audio.base64), (c) => c.charCodeAt(0));
  result.format = audio.format === 'wav' ? 'wav' : audio.format === 'ogg' ? 'ogg' : 'mpeg';
  return result;
}

async function playPreparedSpeech(prepared: PreparedStudentSpeech, signal: AbortSignal) {
  signal.throwIfAborted();
  const { text, options } = prepared;
  if (!text || options.muted || options.volume <= 0) return;
  if (options.providerId === 'browser-native-tts') {
    const browser = playBrowserTTSPreview({
      text,
      voice: options.voice,
      rate: options.speed,
      lang: 'zh-CN',
    });
    signal.addEventListener('abort', browser.cancel, { once: true });
    try {
      await browser.promise;
    } finally {
      signal.removeEventListener('abort', browser.cancel);
    }
    return;
  }
  const url = URL.createObjectURL(
    new Blob([prepared.bytes! as BlobPart], { type: `audio/${prepared.format}` }),
  );
  const audio = new Audio(url);
  audio.volume = Math.max(0, Math.min(1, options.volume));
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', interrupted);
        audio.onended = null;
        audio.onerror = null;
        if (error) reject(error);
        else resolve();
      };
      const interrupted = () => finish(new DOMException('Student speech cancelled', 'AbortError'));
      const timeout = setTimeout(() => finish(new Error('语音播放超时，请检查音频设备。')), 180000);
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error('音频无法播放，请检查浏览器和音频设备。'));
      signal.addEventListener('abort', interrupted, { once: true });
      if (signal.aborted) interrupted();
      else
        void audio
          .play()
          .catch(() => finish(new Error('浏览器未允许播放声音，请重新开启学生朗读。')));
    });
  } finally {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(url);
  }
}

/** Preparation does not touch the currently playing sentence. Only turn cancellation does. */
export function createStudentSpeechPlayer() {
  let active: AbortController | undefined;
  const cancel = () => active?.abort();
  const run = async (
    operation: (signal: AbortSignal) => Promise<void>,
    callerSignal?: AbortSignal,
  ) => {
    cancel();
    const controller = new AbortController();
    active = controller;
    const signal = callerSignal
      ? AbortSignal.any([controller.signal, callerSignal])
      : controller.signal;
    try {
      await operation(signal);
    } finally {
      if (active === controller) active = undefined;
    }
  };
  return {
    cancel,
    prepare: prepareStudentSpeech,
    play: (prepared: PreparedStudentSpeech, signal?: AbortSignal) =>
      run((s) => playPreparedSpeech(prepared, s), signal),
    speak: (text: string, options: StudentSpeechOptions, signal?: AbortSignal) =>
      run(async (s) => playPreparedSpeech(await prepareStudentSpeech(text, options, s), s), signal),
  };
}

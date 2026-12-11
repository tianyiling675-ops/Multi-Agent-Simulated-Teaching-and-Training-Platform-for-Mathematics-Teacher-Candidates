import { createHmac } from 'node:crypto';
import { TrainingError } from './contracts';

export type VoiceTransportMode = 'ws' | 'livekit';

export interface LiveKitVoiceConfig {
  publicUrl: string;
  internalUrl: string;
  apiKey: string;
  apiSecret: string;
  gatewayUrl: string;
}

export function trainingVoiceTransport(
  env: Record<string, string | undefined> = process.env,
): VoiceTransportMode {
  return env.TEACHER_VOICE_TRANSPORT?.trim().toLowerCase() === 'livekit' ? 'livekit' : 'ws';
}

function validateWsUrl(raw: string | undefined, allowAnyHostWs = false): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const localHost = [
      'localhost',
      '127.0.0.1',
      '[::1]',
      'host.docker.internal',
      'livekit',
    ].includes(url.hostname);
    if (
      (url.protocol === 'wss:' || (url.protocol === 'ws:' && (allowAnyHostWs || localHost))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url.href.replace(/\/$/, '');
    }
  } catch {
    // Invalid URL leaves LiveKit unconfigured.
  }
  return undefined;
}

function validateGatewayHttpUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim() || 'http://127.0.0.1:9041';
  try {
    const url = new URL(value);
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url.href.replace(/\/$/, '');
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveLiveKitVoiceConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitVoiceConfig | null {
  const publicUrl = validateWsUrl(env.LIVEKIT_PUBLIC_URL, false);
  const internalUrl = validateWsUrl(env.LIVEKIT_INTERNAL_URL || 'ws://127.0.0.1:7880', true);
  const apiKey = env.LIVEKIT_API_KEY?.trim();
  const apiSecret = env.LIVEKIT_API_SECRET?.trim();
  const gatewayUrl = validateGatewayHttpUrl(env.TEACHER_VOICE_INTERNAL_URL);
  if (
    !publicUrl ||
    !internalUrl ||
    !apiKey ||
    apiKey.length < 4 ||
    !apiSecret ||
    apiSecret.length < 32 ||
    !gatewayUrl
  ) {
    return null;
  }
  return { publicUrl, internalUrl, apiKey, apiSecret, gatewayUrl };
}

function signLiveKitJwt(
  apiKey: string,
  apiSecret: string,
  identity: string,
  roomName: string,
  ttlSeconds = 2 * 60 * 60,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: apiKey,
      sub: identity,
      jti: identity,
      nbf: now - 5,
      exp: now + ttlSeconds,
      video: {
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', apiSecret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export async function mintLiveKitRoomTokens(config: LiveKitVoiceConfig, roomId: string) {
  const roomName = `classroom-${roomId}`;
  const teacherToken = signLiveKitJwt(config.apiKey, config.apiSecret, `teacher-${roomId}`, roomName);
  const agentToken = signLiveKitJwt(config.apiKey, config.apiSecret, `agent-${roomId}`, roomName);
  return { roomName, teacherToken, agentToken };
}

export async function requestGatewayLiveKitJoin(
  config: LiveKitVoiceConfig,
  bridgeSecret: string,
  payload: { roomName: string; agentToken: string; origin: string },
  fetchImpl: typeof fetch = fetch,
) {
  const response = await fetchImpl(`${config.gatewayUrl}/internal/livekit/join`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-training-voice-secret': bridgeSecret,
    },
    body: JSON.stringify({
      roomName: payload.roomName,
      agentToken: payload.agentToken,
      livekitUrl: config.internalUrl,
      origin: payload.origin,
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new TrainingError(
      'VOICE_UNAVAILABLE',
      typeof detail?.message === 'string' ? detail.message : 'LiveKit 课堂语音网关接入失败。',
      503,
    );
  }
}

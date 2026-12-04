import { isTrustedProxyIdentity } from '@/lib/server/client-identity';
import { TrainingError } from './contracts';

/** One public origin for CSRF checks, voice grants and secure identity cookies. */
export function trainingOrigin(request: Request): string {
  const configured = process.env.TEACHER_TRAINING_PUBLIC_URL?.trim();
  try {
    if (configured) {
      const url = new URL(configured);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      )
        throw new Error('Invalid public URL');
      return url.origin;
    }
    const internal = new URL(request.url);
    const trusted = isTrustedProxyIdentity();
    const protocol = trusted
      ? (request.headers.get('x-forwarded-proto') ?? internal.protocol.replace(':', ''))
      : internal.protocol.replace(':', '');
    const host =
      (trusted ? request.headers.get('x-forwarded-host') : null) ??
      request.headers.get('host') ??
      internal.host;
    // Require a single authority. The trusted proxy must overwrite forwarding headers.
    if (!['http', 'https'].includes(protocol) || /[\s,/@?#\\]/.test(host))
      throw new Error('Invalid authority');
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    throw new TrainingError('PUBLIC_ORIGIN_INVALID', '站点公开地址配置无效，请联系管理员。', 503);
  }
}

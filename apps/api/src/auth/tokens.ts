import crypto from 'node:crypto';
import type { UserDto, UserRole } from '@1pill/shared';

export interface SessionTokenPayload {
  sub: number;
  username: string;
  role: UserRole;
  displayName: string;
  jti: string;
  iat: number;
  exp: number;
}

export interface TokenService {
  issueToken(user: UserDto): string;
  verifyToken(token: string): SessionTokenPayload | null;
  revokeToken(token: string): void;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function createTokenService(ttlMs: number = DEFAULT_TTL_MS): TokenService {
  const secret = crypto.randomBytes(32);
  const revokedJtis = new Set<string>();

  function sign(payloadB64: string): string {
    return crypto
      .createHmac('sha256', secret)
      .update(payloadB64)
      .digest('base64url');
  }

  return {
    issueToken(user: UserDto): string {
      const now = Date.now();
      const payload: SessionTokenPayload = {
        sub: user.id,
        username: user.username,
        role: user.role,
        displayName: user.displayName,
        jti: crypto.randomUUID(),
        iat: now,
        exp: now + ttlMs,
      };
      const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
        'base64url',
      );
      const signature = sign(payloadB64);
      return `${payloadB64}.${signature}`;
    },

    verifyToken(token: string): SessionTokenPayload | null {
      if (typeof token !== 'string' || token.length === 0) {
        return null;
      }

      const dotIdx = token.indexOf('.');
      if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
        return null;
      }

      const payloadB64 = token.slice(0, dotIdx);
      const sigB64 = token.slice(dotIdx + 1);
      if (!payloadB64 || !sigB64) {
        return null;
      }

      const expectedSig = sign(payloadB64);
      const actualBuf = Buffer.from(sigB64, 'utf8');
      const expectedBuf = Buffer.from(expectedSig, 'utf8');

      if (
        actualBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(actualBuf, expectedBuf)
      ) {
        return null;
      }

      try {
        const parsed = JSON.parse(
          Buffer.from(payloadB64, 'base64url').toString('utf8'),
        ) as Partial<SessionTokenPayload>;

        if (
          typeof parsed.sub !== 'number' ||
          typeof parsed.username !== 'string' ||
          typeof parsed.role !== 'string' ||
          typeof parsed.jti !== 'string' ||
          typeof parsed.exp !== 'number'
        ) {
          return null;
        }

        if (Date.now() > parsed.exp) {
          return null;
        }

        if (revokedJtis.has(parsed.jti)) {
          return null;
        }

        return parsed as SessionTokenPayload;
      } catch {
        return null;
      }
    },

    revokeToken(token: string): void {
      const verified = this.verifyToken(token);
      if (verified) {
        revokedJtis.add(verified.jti);
      }
    },
  };
}

import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;

export function hashPin(pin: string): string {
  if (typeof pin !== 'string' || pin.trim().length < 4) {
    throw new Error('PIN must be a non-empty string of at least 4 characters.');
  }

  const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
  const derived = crypto
    .scryptSync(pin, salt, KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    })
    .toString('hex');

  return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt}:${derived}`;
}

export function verifyPin(pin: string, storedHash: string): boolean {
  if (
    typeof pin !== 'string' ||
    pin.length === 0 ||
    typeof storedHash !== 'string' ||
    storedHash.length === 0
  ) {
    return false;
  }

  const parts = storedHash.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const [, nStr, rStr, pStr, salt, expectedHex] = parts;
  const N = Number.parseInt(nStr, 10);
  const r = Number.parseInt(rStr, 10);
  const p = Number.parseInt(pStr, 10);

  if (
    !Number.isInteger(N) ||
    N <= 1 ||
    !Number.isInteger(r) ||
    r < 1 ||
    !Number.isInteger(p) ||
    p < 1 ||
    !salt ||
    !expectedHex ||
    expectedHex.length % 2 !== 0 ||
    !/^[0-9a-fA-F]+$/.test(expectedHex)
  ) {
    return false;
  }

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const actualBuf = crypto.scryptSync(pin, salt, expectedBuf.length, {
      N,
      r,
      p,
    });
    if (actualBuf.length !== expectedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  } catch {
    return false;
  }
}

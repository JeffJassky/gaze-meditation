import crypto from 'node:crypto';

/** Lifetime of every emailed address-verification link. */
export const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/** Lifetime of an emailed password-reset link. */
export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

export function newToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Accept only the exact shape `newToken` produces. Request bodies are JSON, so
 * an unchecked "token" can be an object such as `{ "$ne": null }`, which Mongo
 * would treat as an operator matching any account with an outstanding token.
 */
export function parseToken(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

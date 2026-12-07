import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function canonicalFiles(input) {
  const files = input.files && typeof input.files === 'object' && !Array.isArray(input.files) ? input.files : null;
  if (!files) {
    if (typeof input.content !== 'string') {
      const error = new Error('Provide either a files object or content string.');
      error.status = 400;
      error.code = 'MISSING_CONTENT';
      throw error;
    }
    return input.content;
  }
  return Object.keys(files).sort().map((path) => `${path}\0${String(files[path])}`).join('\0\n');
}

export function digestPayload(input) {
  return createHash('sha256').update(canonicalFiles(input)).digest('hex');
}

export function codeSigningIntegrity(input, env = process.env) {
  const secret = env.ARIX_SIGNING_SECRET;
  if (!secret || secret.length < 32) {
    const error = new Error('ARIX_SIGNING_SECRET must be configured with at least 32 characters.');
    error.status = 503;
    error.code = 'SIGNING_NOT_CONFIGURED';
    throw error;
  }
  const action = input.action || 'sign';
  const digest = digestPayload(input);
  const expected = createHmac('sha256', secret).update(digest).digest('hex');
  if (action === 'sign') {
    return { action, algorithm: 'HMAC-SHA256', digest, signature: expected, signedAt: new Date().toISOString() };
  }
  if (action === 'verify') {
    const supplied = String(input.signature || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(supplied)) {
      return { action, algorithm: 'HMAC-SHA256', digest, valid: false };
    }
    const left = Buffer.from(expected, 'hex');
    const right = Buffer.from(supplied, 'hex');
    const valid = left.length === right.length && timingSafeEqual(left, right);
    return { action, algorithm: 'HMAC-SHA256', digest, valid };
  }
  const error = new Error('action must be sign or verify.');
  error.status = 400;
  error.code = 'INVALID_ACTION';
  throw error;
}

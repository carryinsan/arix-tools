import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { redisKey } from './redis.js';
import { positiveInt } from './validation.js';

export function hashApiKey(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function extractBearer(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header));
  if (match) return match[1].trim();
  const alternate = req.headers?.['x-arix-key'];
  return typeof alternate === 'string' ? alternate.trim() : '';
}

export async function authenticate(req, redis) {
  const token = extractBearer(req);
  if (!token || !token.startsWith('arix_live_')) {
    const error = new Error('A valid Arix API key is required in Authorization: Bearer <key>.');
    error.status = 401;
    error.code = 'UNAUTHORIZED';
    throw error;
  }
  const digest = hashApiKey(token);
  const record = await redis.getJson(redisKey('key', digest));
  if (!record || record.revoked) {
    const error = new Error('The API key is invalid or revoked.');
    error.status = 401;
    error.code = 'INVALID_API_KEY';
    throw error;
  }
  const origin = req.headers?.origin;
  const host = req.headers?.host;
  const fallbackProto = req.socket?.encrypted ? 'https' : 'http';
  const forwardedProto = String(req.headers?.['x-forwarded-proto'] || fallbackProto).split(',')[0].trim();
  const sameOrigin = Boolean(origin && host && origin === `${forwardedProto}://${host}`);
  if (origin && !sameOrigin) {
    const allowed = Array.isArray(record.allowedOrigins) ? record.allowedOrigins : [];
    if (!allowed.includes('*') && !allowed.includes(origin)) {
      const error = new Error('This browser origin is not allowed for this API key.');
      error.status = 403;
      error.code = 'ORIGIN_NOT_ALLOWED';
      throw error;
    }
  }
  return { token, digest, record };
}

export function authenticateAdmin(req, env = process.env) {
  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header));
  const altHeader = req.headers?.['x-arix-admin-token'];
  const supplied = match?.[1]?.trim() || (typeof altHeader === 'string' ? altHeader.trim() : '');
  const expected = String(env.ARIX_ADMIN_TOKEN || '').trim();
  if (!expected || !constantTimeEqual(supplied, expected)) {
    const error = new Error('Admin authentication failed.');
    error.status = 401;
    error.code = 'ADMIN_UNAUTHORIZED';
    throw error;
  }
}

export async function createDeveloperKey(redis, body, env = process.env) {
  const token = `arix_live_${randomBytes(32).toString('base64url')}`;
  const digest = hashApiKey(token);
  const id = randomBytes(8).toString('hex');
  const allowedOrigins = Array.isArray(body.allowedOrigins)
    ? body.allowedOrigins.filter((item) => typeof item === 'string' && item.length <= 300).slice(0, 20).map((item) => {
        const trimmed = item.trim();
        if (trimmed === '*') return '*';
        try {
          const parsed = new URL(trimmed);
          return ['https:', 'http:'].includes(parsed.protocol) ? parsed.origin : null;
        } catch { return null; }
      }).filter(Boolean)
    : [];
  const record = {
    id,
    label: typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : 'Arix Tool developer key',
    createdAt: new Date().toISOString(),
    revoked: false,
    tier: 'free',
    monthlyLimit: positiveInt(env.ARIX_FREE_MONTHLY_LIMIT, 5000),
    rpm: positiveInt(env.ARIX_FREE_RPM, 60),
    networkAllowed: body.networkAllowed === true,
    allowedOrigins
  };
  await redis.setJson(redisKey('key', digest), record);
  await redis.command('SADD', redisKey('keys', 'index'), digest);
  await redis.setJson(redisKey('keyid', id), { digest });
  return { apiKey: token, key: record };
}

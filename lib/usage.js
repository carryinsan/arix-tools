import { redisKey } from './redis.js';
import { positiveInt } from './validation.js';

const QUOTA_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local increment = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if current + increment > limit then return -1 end
local next = redis.call('INCRBY', KEYS[1], increment)
if next == increment then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
return next
`;

const RPM_LUA = `
local next = redis.call('INCR', KEYS[1])
if next == 1 then redis.call('EXPIRE', KEYS[1], 90) end
if next > tonumber(ARGV[1]) then return -1 end
return next
`;

export async function consumeQuota(redis, record, digest, env = process.env) {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const bucket = Math.floor(Date.now() / 60000);
  const quotaKey = redisKey('usage', digest, month);
  const rpmKey = redisKey('rpm', digest, bucket);
  const monthlyLimit = positiveInt(record.monthlyLimit ?? env.ARIX_FREE_MONTHLY_LIMIT, 5000);
  const rpmLimit = positiveInt(record.rpm ?? env.ARIX_FREE_RPM, 60);
  const rpm = Number(await redis.command('EVAL', RPM_LUA, 1, rpmKey, rpmLimit));
  if (rpm < 0) {
    const error = new Error(`Rate limit reached (${rpmLimit} requests per minute).`);
    error.status = 429;
    error.code = 'RATE_LIMITED';
    error.retryAfter = Math.max(1, 60 - (Math.floor(Date.now() / 1000) % 60));
    throw error;
  }
  const count = Number(await redis.command('EVAL', QUOTA_LUA, 1, quotaKey, 1, monthlyLimit, 35 * 24 * 60 * 60));
  if (count < 0) {
    const error = new Error(`Free tier monthly quota reached (${monthlyLimit} tool calls).`);
    error.status = 429;
    error.code = 'MONTHLY_QUOTA_EXCEEDED';
    throw error;
  }
  return { month, count, monthlyLimit, rpmLimit };
}

export async function getUsage(redis, record, digest, env = process.env) {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const key = redisKey('usage', digest, month);
  const used = Number((await redis.command('GET', key)) || 0);
  const monthlyLimit = positiveInt(record.monthlyLimit ?? env.ARIX_FREE_MONTHLY_LIMIT, 5000);
  const rpmLimit = positiveInt(record.rpm ?? env.ARIX_FREE_RPM, 60);
  return {
    keyId: record.id,
    label: record.label,
    tier: record.tier || 'free',
    month,
    toolCalls: used,
    monthlyLimit,
    remaining: Math.max(0, monthlyLimit - used),
    requestsPerMinute: rpmLimit,
    networkAccessEnabled: record.networkAllowed === true,
    allowedOrigins: record.allowedOrigins || []
  };
}

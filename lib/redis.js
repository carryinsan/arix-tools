export const DEFAULT_UPSTASH_REDIS_REST_URL = 'https://immortal-eagle-36171.upstash.io';
export const DEFAULT_UPSTASH_REDIS_REST_TOKEN = 'AY1LAAIgcDE5MjFiMmNkNGQ4M2M0ODQ2YWNhYjU0YmFmMzlhNjliNw';

const DEFAULT_TIMEOUT_MS = 8000;

function parseTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1000) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(parsed), 30000);
}

export class RedisClient {
  constructor(env = process.env) {
    const rawUrl = env && env.UPSTASH_REDIS_REST_URL !== undefined
      ? env.UPSTASH_REDIS_REST_URL
      : DEFAULT_UPSTASH_REDIS_REST_URL;
    const rawToken = env && env.UPSTASH_REDIS_REST_TOKEN !== undefined
      ? env.UPSTASH_REDIS_REST_TOKEN
      : DEFAULT_UPSTASH_REDIS_REST_TOKEN;
    this.url = String(rawUrl || DEFAULT_UPSTASH_REDIS_REST_URL).trim().replace(/\/+$/, '');
    this.token = String(rawToken || DEFAULT_UPSTASH_REDIS_REST_TOKEN).trim();
    this.timeoutMs = parseTimeout(env?.ARIX_REDIS_TIMEOUT_MS);
  }

  get configured() {
    return Boolean(this.url && this.token);
  }

  async command(...args) {
    if (!this.configured) {
      const error = new Error('Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
      error.code = 'REDIS_NOT_CONFIGURED';
      throw error;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(args),
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.error) {
        const error = new Error(data.error || `Upstash request failed with HTTP ${response.status}`);
        error.code = 'REDIS_COMMAND_FAILED';
        throw error;
      }
      return data.result;
    } catch (error) {
      if (error?.name === 'AbortError') {
        const timeout = new Error('Upstash Redis request timed out.');
        timeout.code = 'REDIS_TIMEOUT';
        throw timeout;
      }
      if (!error?.code) {
        const networkError = new Error(error?.message || 'Upstash Redis network request failed.');
        networkError.code = 'REDIS_NETWORK_ERROR';
        throw networkError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async getJson(key) {
    const value = await this.command('GET', key);
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(String(value)); } catch { return null; }
  }

  async setJson(key, value, ttlSeconds = 0) {
    const serialized = JSON.stringify(value);
    const ttl = Math.floor(Number(ttlSeconds));
    if (Number.isFinite(ttl) && ttl > 0) return this.command('SET', key, serialized, 'EX', ttl);
    return this.command('SET', key, serialized);
  }

  async ping() {
    return this.command('PING');
  }
}

export function redisKey(...parts) {
  return ['arix', ...parts.map((part) => String(part).replace(/[^a-zA-Z0-9:_-]/g, '_'))].join(':');
}

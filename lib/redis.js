const DEFAULT_TIMEOUT_MS = 8000;

export class RedisClient {
  constructor(env = process.env) {
    this.url = String(env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
    this.token = String(env.UPSTASH_REDIS_REST_TOKEN || '');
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
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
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
      if (error.name === 'AbortError') {
        const timeout = new Error('Upstash Redis request timed out.');
        timeout.code = 'REDIS_TIMEOUT';
        throw timeout;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async getJson(key) {
    const value = await this.command('GET', key);
    if (value === null || value === undefined) return null;
    try { return JSON.parse(value); } catch { return null; }
  }

  async setJson(key, value, ttlSeconds = 0) {
    const serialized = JSON.stringify(value);
    if (ttlSeconds > 0) return this.command('SET', key, serialized, 'EX', ttlSeconds);
    return this.command('SET', key, serialized);
  }

  async ping() {
    return this.command('PING');
  }
}

export function redisKey(...parts) {
  return ['arix', ...parts.map((part) => String(part).replace(/[^a-zA-Z0-9:_-]/g, '_'))].join(':');
}

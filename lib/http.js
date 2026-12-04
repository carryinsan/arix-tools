import { randomId } from './validation.js';

export function sendJson(res, status, body, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, String(value));
  res.end(JSON.stringify(body));
}

export async function readJson(req, maxBytes = Number(process.env.ARIX_MAX_BODY_BYTES || 1048576)) {
  if (req.body !== undefined) {
    if (typeof req.body === 'object' && req.body !== null && !Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body || '{}'); } catch {
        const error = new Error('Request body must be valid JSON.');
        error.status = 400;
        error.code = 'INVALID_JSON';
        throw error;
      }
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error(`Request body exceeds ${maxBytes} bytes.`);
      error.status = 413;
      error.code = 'BODY_TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    const error = new Error('Request body must be valid JSON.');
    error.status = 400;
    error.code = 'INVALID_JSON';
    throw error;
  }
}

export function withRequestId(req, res) {
  const inbound = req.headers?.['x-request-id'];
  const requestId = typeof inbound === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(inbound) ? inbound : randomId(8);
  res.setHeader('X-Request-Id', requestId);
  return requestId;
}

export function applyCors(req, res, env = process.env) {
  const origin = req.headers?.origin;
  const configured = String(env.ARIX_CORS_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean);
  const allowAny = configured.includes('*');
  if (origin && (allowAny || configured.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', allowAny ? '*' : origin);
    if (!allowAny) res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-Request-Id');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

export function errorPayload(error, requestId) {
  const status = Number(error.status) || 500;
  return {
    error: {
      code: error.code || 'INTERNAL_ERROR',
      message: status >= 500 ? (error.code === 'REDIS_NOT_CONFIGURED' ? error.message : 'The request could not be completed.') : error.message,
      requestId,
      ...(error.retryAfter ? { retryAfter: error.retryAfter } : {})
    }
  };
}

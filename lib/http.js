import { positiveInt, randomId } from './validation.js';

export function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, String(value));
  }
  res.end(JSON.stringify(body));
}

function invalidJsonError() {
  const error = new Error('Request body must be valid JSON.');
  error.status = 400;
  error.code = 'INVALID_JSON';
  return error;
}

function bodyTooLargeError(maxBytes) {
  const error = new Error(`Request body exceeds ${maxBytes} bytes.`);
  error.status = 413;
  error.code = 'BODY_TOO_LARGE';
  return error;
}

export async function readJson(req, maxBytes = positiveInt(process.env.ARIX_MAX_BODY_BYTES, 1048576)) {
  const limit = positiveInt(maxBytes, 1048576);
  if (req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > limit) throw bodyTooLargeError(limit);
      if (!req.body.length) return {};
      try { return JSON.parse(req.body.toString('utf8')); } catch { throw invalidJsonError(); }
    }
    if (typeof req.body === 'object' && req.body !== null) return req.body;
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > limit) throw bodyTooLargeError(limit);
      try { return JSON.parse(req.body || '{}'); } catch { throw invalidJsonError(); }
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw bodyTooLargeError(limit);
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalidJsonError(); }
}

export function withRequestId(req, res) {
  const inbound = req.headers?.['x-request-id'];
  const requestId = typeof inbound === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(inbound) ? inbound : randomId(8);
  if (!res.headersSent) res.setHeader('X-Request-Id', requestId);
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
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-Request-Id,X-Arix-Key');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

export function errorPayload(error, requestId) {
  const status = Number(error?.status) || 500;
  const safeServerCodes = new Set(['REDIS_NOT_CONFIGURED', 'SIGNING_NOT_CONFIGURED', 'RUNNER_OFFLINE', 'RUNNER_REQUIRED']);
  return {
    error: {
      code: error?.code || 'INTERNAL_ERROR',
      message: status >= 500 ? (safeServerCodes.has(error?.code) ? error.message : 'The request could not be completed.') : (error?.message || 'Request failed.'),
      requestId,
      ...(error?.retryAfter ? { retryAfter: error.retryAfter } : {}),
      ...(error?.setupCommand ? { setupCommand: error.setupCommand } : {}),
      ...(error?.noJobQueued ? { noJobQueued: true } : {}),
      ...(error?.charged === false ? { charged: false } : {})
    }
  };
}

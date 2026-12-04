import { randomBytes } from 'node:crypto';

export function randomId(bytes = 12) {
  return randomBytes(bytes).toString('hex');
}

export function safeProjectId(value = 'default') {
  const id = String(value || 'default');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    const error = new Error('projectId must be 1-64 characters: letters, numbers, underscore or hyphen.');
    error.status = 400;
    error.code = 'INVALID_PROJECT_ID';
    throw error;
  }
  return id;
}

export function safeWorkspacePath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240) {
    const error = new Error('Path must be a non-empty string of at most 240 characters.');
    error.status = 400;
    error.code = 'INVALID_PATH';
    throw error;
  }
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.includes('\0')) {
    const error = new Error('Absolute paths and NUL bytes are not allowed.');
    error.status = 400;
    error.code = 'INVALID_PATH';
    throw error;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    const error = new Error('Path traversal and empty path segments are not allowed.');
    error.status = 400;
    error.code = 'INVALID_PATH';
    throw error;
  }
  return segments.join('/');
}

export function safeToolName(value) {
  return /^[a-z][a-z0-9_]{1,80}$/.test(String(value));
}

export function parseJsonObject(value, label = 'input') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const error = new Error(`${label} must be a JSON object.`);
    error.status = 400;
    error.code = 'INVALID_INPUT';
    throw error;
  }
  return value;
}

export function boundedString(value, label, max = 10000, required = true) {
  if (value === undefined || value === null) {
    if (required) {
      const error = new Error(`${label} is required.`);
      error.status = 400;
      error.code = 'MISSING_FIELD';
      throw error;
    }
    return '';
  }
  if (typeof value !== 'string' || value.length > max) {
    const error = new Error(`${label} must be a string no longer than ${max} characters.`);
    error.status = 400;
    error.code = 'INVALID_FIELD';
    throw error;
  }
  return value;
}

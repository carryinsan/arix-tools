import { redisKey } from './redis.js';
import { positiveInt, safeProjectId, safeWorkspacePath } from './validation.js';

function decodeHash(raw) {
  if (Array.isArray(raw)) {
    const output = {};
    for (let index = 0; index < raw.length; index += 2) output[raw[index]] = raw[index + 1];
    return output;
  }
  if (raw && typeof raw === 'object') return raw;
  return {};
}

export async function readWorkspace(redis, keyId, projectId = 'default') {
  const project = safeProjectId(projectId);
  const raw = await redis.command('HGETALL', redisKey('workspace', keyId, project));
  const values = decodeHash(raw);
  const files = {};
  for (const [path, content] of Object.entries(values)) {
    try { files[safeWorkspacePath(path)] = String(content); } catch { /* ignore corrupt legacy path */ }
  }
  return files;
}

export async function persistWorkspace(redis, keyId, projectId, files, env = process.env) {
  const project = safeProjectId(projectId);
  const workspaceKey = redisKey('workspace', keyId, project);
  const existing = await readWorkspace(redis, keyId, project);
  const maxFiles = positiveInt(env.ARIX_MAX_FILES, 1000);
  const maxBytes = positiveInt(env.ARIX_WORKSPACE_LIMIT_BYTES, 2097152);
  const maxFileBytes = positiveInt(env.ARIX_FILE_LIMIT_BYTES, 262144);
  const entries = Object.entries(files || {});
  if (entries.length > maxFiles) {
    const error = new Error(`Workspace file count exceeds ${maxFiles}.`);
    error.status = 413;
    error.code = 'WORKSPACE_FILE_LIMIT';
    throw error;
  }
  const normalizedEntries = [];
  let total = 0;
  for (const [rawPath, content] of entries) {
    const path = safeWorkspacePath(rawPath);
    if (typeof content !== 'string') {
      const error = new Error(`Workspace content for ${path} must be text.`);
      error.status = 400;
      error.code = 'INVALID_FILE_CONTENT';
      throw error;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > maxFileBytes) {
      const error = new Error(`Workspace file ${path} exceeds ${maxFileBytes} bytes.`);
      error.status = 413;
      error.code = 'FILE_SIZE_LIMIT';
      throw error;
    }
    total += bytes;
    normalizedEntries.push([path, content, bytes]);
  }
  if (total > maxBytes) {
    const error = new Error(`Workspace exceeds ${maxBytes} bytes.`);
    error.status = 413;
    error.code = 'WORKSPACE_SIZE_LIMIT';
    throw error;
  }
  // Batch HSET operations to avoid one REST round-trip per file. Bound each
  // batch by raw UTF-8 bytes so JSON escaping stays comfortably below provider limits.
  const batchByteLimit = 256 * 1024;
  let batch = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    await redis.command('HSET', workspaceKey, ...batch);
    batch = [];
    batchBytes = 0;
  };
  for (const [path, content, bytes] of normalizedEntries) {
    const entryBytes = bytes + Buffer.byteLength(path, 'utf8');
    if (batch.length && batchBytes + entryBytes > batchByteLimit) await flush();
    batch.push(path, content);
    batchBytes += entryBytes;
  }
  await flush();
  const nextPaths = new Set(normalizedEntries.map(([path]) => path));
  const removed = Object.keys(existing).filter((oldPath) => !nextPaths.has(oldPath));
  for (let i = 0; i < removed.length; i += 100) {
    await redis.command('HDEL', workspaceKey, ...removed.slice(i, i + 100));
  }
  return { files: normalizedEntries.length, bytes: total };
}

export async function fileSystemTool(redis, keyId, input, env = process.env) {
  const action = String(input.action || 'list');
  const project = safeProjectId(input.projectId || 'default');
  const workspaceKey = redisKey('workspace', keyId, project);
  const files = await readWorkspace(redis, keyId, project);
  const maxFile = positiveInt(env.ARIX_FILE_LIMIT_BYTES, 262144);

  if (action === 'list') {
    const rawPrefix = typeof input.prefix === 'string' ? input.prefix.replace(/\/+$/, '') : '';
    const prefix = rawPrefix ? safeWorkspacePath(rawPrefix) : '';
    const paths = Object.keys(files).filter((path) => !prefix || path === prefix || path.startsWith(`${prefix}/`)).sort();
    return { action, projectId: project, files: paths.map((path) => ({ path, bytes: Buffer.byteLength(files[path], 'utf8') })), count: paths.length };
  }
  if (action === 'read') {
    const path = safeWorkspacePath(input.path);
    if (!(path in files)) {
      const error = new Error(`File not found: ${path}`);
      error.status = 404;
      error.code = 'FILE_NOT_FOUND';
      throw error;
    }
    return { action, projectId: project, path, content: files[path], bytes: Buffer.byteLength(files[path], 'utf8') };
  }
  if (action === 'write') {
    const path = safeWorkspacePath(input.path);
    if (typeof input.content !== 'string') {
      const error = new Error('content must be a string.');
      error.status = 400;
      error.code = 'INVALID_CONTENT';
      throw error;
    }
    const bytes = Buffer.byteLength(input.content, 'utf8');
    if (bytes > maxFile) {
      const error = new Error(`File exceeds ${maxFile} bytes.`);
      error.status = 413;
      error.code = 'FILE_SIZE_LIMIT';
      throw error;
    }
    files[path] = input.content;
    const saved = await persistWorkspace(redis, keyId, project, files, env);
    return { action, projectId: project, path, bytes, ...saved };
  }
  if (action === 'delete') {
    const path = safeWorkspacePath(input.path);
    if (!(path in files)) return { action, projectId: project, path, deleted: false };
    await redis.command('HDEL', workspaceKey, path);
    return { action, projectId: project, path, deleted: true };
  }
  if (action === 'move') {
    const from = safeWorkspacePath(input.from);
    const to = safeWorkspacePath(input.to);
    if (!(from in files)) {
      const error = new Error(`File not found: ${from}`);
      error.status = 404;
      error.code = 'FILE_NOT_FOUND';
      throw error;
    }
    if (from === to) {
      const totalBytes = Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0);
      return { action, projectId: project, from, to, files: Object.keys(files).length, bytes: totalBytes };
    }
    if (to in files && input.overwrite !== true) {
      const error = new Error(`Destination already exists: ${to}`);
      error.status = 409;
      error.code = 'DESTINATION_EXISTS';
      throw error;
    }
    files[to] = files[from];
    delete files[from];
    const saved = await persistWorkspace(redis, keyId, project, files, env);
    return { action, projectId: project, from, to, ...saved };
  }
  if (action === 'stat') {
    const path = safeWorkspacePath(input.path);
    if (!(path in files)) return { action, projectId: project, path, exists: false };
    return { action, projectId: project, path, exists: true, bytes: Buffer.byteLength(files[path], 'utf8'), lines: files[path].split('\n').length };
  }
  const error = new Error('action must be list, read, write, delete, move or stat.');
  error.status = 400;
  error.code = 'INVALID_ACTION';
  throw error;
}

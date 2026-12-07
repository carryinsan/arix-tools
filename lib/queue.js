import { positiveInt, randomId, safeHexId, safeProjectId, safeWorkspacePath } from './validation.js';
import { redisKey } from './redis.js';
import { readWorkspace } from './files.js';
import { TOOL_BY_NAME } from './registry.js';

const QUEUE_KEY = redisKey('jobs', 'queue');
const PROCESSING_KEY = redisKey('jobs', 'processing');

function defaultCodeFilename(toolName, input) {
  if (typeof input.path === 'string' && input.path.trim()) return safeWorkspacePath(input.path);
  if (typeof input.filename === 'string' && input.filename.trim()) return safeWorkspacePath(input.filename);
  const lang = String(input.language || '').toLowerCase();
  if (toolName === 'python_runtime' || lang === 'python') return 'main.py';
  if (toolName === 'transpiler' || toolName === 'type_checker' || lang === 'typescript') return 'main.ts';
  if (lang === 'java') return 'Main.java';
  if (lang === 'c') return 'main.c';
  if (lang === 'cpp') return 'main.cpp';
  return 'main.js';
}

export async function readQueueDepth(redis) {
  const [queued, processing] = await Promise.all([
    redis.command('LLEN', QUEUE_KEY),
    redis.command('LLEN', PROCESSING_KEY)
  ]);
  return Number(queued || 0) + Number(processing || 0);
}

export async function enqueueToolJob(redis, auth, toolName, input, env = process.env) {
  const tool = TOOL_BY_NAME.get(toolName);
  if (!tool) {
    const error = new Error(`Unknown tool: ${toolName}`);
    error.status = 404;
    error.code = 'UNKNOWN_TOOL';
    throw error;
  }
  if (!tool.requiresRunner) {
    const error = new Error('This tool executes in the API control plane and should not be queued.');
    error.status = 400;
    error.code = 'DIRECT_TOOL';
    throw error;
  }
  const projectId = safeProjectId(input.projectId || 'default');
  const heartbeat = await redis.getJson(redisKey('runner', 'heartbeat'));
  const heartbeatTtlMs = positiveInt(env.ARIX_RUNNER_HEARTBEAT_TTL, 30) * 1000;
  if (!heartbeat || Date.now() - Number(heartbeat.at || 0) > heartbeatTtlMs) {
    const error = new Error('The Arix Tool execution worker is offline. Start runner/worker.js on a Docker-capable machine. No job was queued.');
    error.status = 503;
    error.code = 'RUNNER_OFFLINE';
    throw error;
  }
  if (input.allowNetwork === true && auth.record.networkAllowed !== true) {
    const error = new Error('Network access is not enabled for this API key. Ask the project administrator to grant it.');
    error.status = 403;
    error.code = 'NETWORK_PERMISSION_REQUIRED';
    throw error;
  }
  const queueLimit = positiveInt(env.ARIX_MAX_QUEUE_DEPTH, 100);
  const queueDepth = await readQueueDepth(redis);
  if (queueDepth >= queueLimit) {
    const error = new Error(`Execution queue is full (${queueDepth}/${queueLimit}). Retry when jobs finish.`);
    error.status = 429;
    error.code = 'QUEUE_FULL';
    error.retryAfter = 15;
    throw error;
  }
  const files = await readWorkspace(redis, auth.record.id, projectId);
  if (typeof input.code === 'string') {
    const maxFileBytes = positiveInt(env.ARIX_FILE_LIMIT_BYTES, 262144);
    if (Buffer.byteLength(input.code, 'utf8') > maxFileBytes) {
      const error = new Error(`Inline code exceeds ${maxFileBytes} bytes.`);
      error.status = 413;
      error.code = 'FILE_SIZE_LIMIT';
      throw error;
    }
    const filename = defaultCodeFilename(toolName, input);
    files[filename] = input.code;
  }
  const jobId = randomId(16);
  const now = new Date().toISOString();
  const job = {
    id: jobId,
    tool: toolName,
    keyId: auth.record.id,
    projectId,
    input: { ...input, projectId, allowNetwork: input.allowNetwork === true && auth.record.networkAllowed === true },
    files,
    status: 'queued',
    createdAt: now,
    updatedAt: now
  };
  const ttl = positiveInt(env.ARIX_JOB_TTL_SECONDS, 86400);
  await redis.setJson(redisKey('job', jobId), job, ttl);
  await redis.command('LPUSH', QUEUE_KEY, jobId);
  return { jobId, status: 'queued', createdAt: now, statusUrl: `/api/v1/jobs/${jobId}` };
}

export async function readJob(redis, jobId, keyId) {
  if (!safeHexId(jobId, 16, 64)) {
    const error = new Error('Job not found.');
    error.status = 404;
    error.code = 'JOB_NOT_FOUND';
    throw error;
  }
  const job = await redis.getJson(redisKey('job', jobId));
  if (!job || job.keyId !== keyId) {
    const error = new Error('Job not found.');
    error.status = 404;
    error.code = 'JOB_NOT_FOUND';
    throw error;
  }
  const { id, tool, projectId, status, createdAt, updatedAt, completedAt, result, error } = job;
  return { id, tool, projectId, status, createdAt, updatedAt, completedAt, result, error };
}

export async function readRunnerHeartbeat(redis, env = process.env) {
  const heartbeat = await redis.getJson(redisKey('runner', 'heartbeat'));
  const maxAge = positiveInt(env.ARIX_RUNNER_HEARTBEAT_TTL, 30) * 1000;
  const online = Boolean(heartbeat && Date.now() - Number(heartbeat.at || 0) < maxAge);
  return { online, runnerId: online ? heartbeat.runnerId : null, lastSeen: online ? heartbeat.at : null, image: online ? heartbeat.image : null };
}

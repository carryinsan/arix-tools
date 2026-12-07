import { RedisClient, redisKey } from './redis.js';
import { sendJson, readJson, applyCors, withRequestId, errorPayload } from './http.js';
import { authenticate, createDeveloperKey } from './auth.js';
import { publicToolList, TOOL_BY_NAME } from './registry.js';
import { consumeQuota, getUsage } from './usage.js';
import { fileSystemTool } from './files.js';
import { codeSigningIntegrity } from './crypto-tools.js';
import { enqueueToolJob, readJob, readRunnerHeartbeat, readQueueDepth, runnerOfflineError, RUNNER_SETUP_COMMAND } from './queue.js';
import { canRunInServerlessFallback, runInServerlessFallback } from './serverless-fallback.js';
import { parseJsonObject, positiveInt, safeHexId, safeToolName } from './validation.js';

const redis = new RedisClient();

function pathOf(req) {
  try { return new URL(req.url || '/', 'http://arix.local').pathname.replace(/\/+$/, '') || '/'; }
  catch { return '/'; }
}

async function handleAdmin(req, res, parts) {
  if (req.method === 'POST' && parts.length === 4 && parts[3] === 'keys') {
    const body = parseJsonObject(await readJson(req));
    const created = await createDeveloperKey(redis, body);
    return sendJson(res, 201, { success: true, apiKey: created.apiKey, key: created.key, warning: 'This API key is shown only once. Store it securely; never put it in browser-side production code.' });
  }
  if (req.method === 'GET' && parts.length === 4 && parts[3] === 'keys') {
    const digests = await redis.command('SMEMBERS', redisKey('keys', 'index')) || [];
    const keys = [];
    for (const digest of digests.slice(0, 500)) {
      const record = await redis.getJson(redisKey('key', digest));
      if (record) keys.push({ ...record, digest: undefined });
    }
    return sendJson(res, 200, { keys });
  }
  if (req.method === 'POST' && parts.length === 6 && parts[3] === 'keys' && parts[5] === 'revoke') {
    const keyId = parts[4];
    if (!safeHexId(keyId, 8, 64)) return sendJson(res, 404, { error: { code: 'KEY_NOT_FOUND', message: 'Key not found.' } });
    const mapping = await redis.getJson(redisKey('keyid', keyId));
    if (!mapping?.digest) return sendJson(res, 404, { error: { code: 'KEY_NOT_FOUND', message: 'Key not found.' } });
    const record = await redis.getJson(redisKey('key', mapping.digest));
    if (!record) return sendJson(res, 404, { error: { code: 'KEY_NOT_FOUND', message: 'Key not found.' } });
    record.revoked = true;
    record.revokedAt = new Date().toISOString();
    await redis.setJson(redisKey('key', mapping.digest), record);
    return sendJson(res, 200, { success: true, keyId, revoked: true });
  }
  return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
}

async function toolCall(req, res, toolName, requestId) {
  if (!safeToolName(toolName) || !TOOL_BY_NAME.has(toolName)) {
    return sendJson(res, 404, { error: { code: 'UNKNOWN_TOOL', message: 'Unknown tool.' }, requestId });
  }
  const auth = await authenticate(req, redis);
  const input = parseJsonObject(await readJson(req));
  const tool = TOOL_BY_NAME.get(toolName);

  // Fail closed before charging quota if prerequisites are not met.
  if (toolName === 'code_signing_integrity_checker') {
    const secret = process.env.ARIX_SIGNING_SECRET;
    if (!secret || secret.length < 32) {
      return sendJson(res, 503, { error: { code: 'SIGNING_NOT_CONFIGURED', message: 'ARIX_SIGNING_SECRET must be configured with at least 32 characters.' }, requestId });
    }
  }

  let useFallback = false;
  if (tool.requiresRunner) {
    const heartbeat = await readRunnerHeartbeat(redis);
    if (!heartbeat.online) {
      if (canRunInServerlessFallback(toolName, input)) {
        useFallback = true;
      } else {
        const offline = runnerOfflineError();
        return sendJson(res, 503, {
          error: { code: offline.code, message: offline.message, setupCommand: offline.setupCommand, noJobQueued: true, charged: false, requestId }
        });
      }
    } else {
      if (input.allowNetwork === true && auth.record.networkAllowed !== true) {
        return sendJson(res, 403, { error: { code: 'NETWORK_PERMISSION_REQUIRED', message: 'This API key does not have network permission.' }, requestId });
      }
      const queueDepth = await readQueueDepth(redis);
      const queueLimit = positiveInt(process.env.ARIX_MAX_QUEUE_DEPTH, 100);
      if (queueDepth >= queueLimit) {
        return sendJson(res, 429, { error: { code: 'QUEUE_FULL', message: `Execution queue is full (${queueDepth}/${queueLimit}). Retry when jobs finish.` }, requestId }, { 'Retry-After': '15' });
      }
    }
  }

  const usage = await consumeQuota(redis, auth.record, auth.digest);
  if (toolName === 'file_system_manager') {
    const result = await fileSystemTool(redis, auth.record.id, input);
    return sendJson(res, 200, { success: true, tool: toolName, result, usage: { month: usage.month, toolCalls: usage.count, monthlyLimit: usage.monthlyLimit }, requestId });
  }
  if (toolName === 'code_signing_integrity_checker') {
    const result = codeSigningIntegrity(input);
    return sendJson(res, 200, { success: true, tool: toolName, result, usage: { month: usage.month, toolCalls: usage.count, monthlyLimit: usage.monthlyLimit }, requestId });
  }
  if (useFallback) {
    const result = await runInServerlessFallback(redis, auth.record.id, toolName, input);
    return sendJson(res, 200, { success: true, tool: toolName, result, usage: { month: usage.month, toolCalls: usage.count, monthlyLimit: usage.monthlyLimit }, requestId });
  }
  const job = await enqueueToolJob(redis, auth, toolName, input, process.env, { preflightComplete: true });
  return sendJson(res, 202, { success: true, tool: toolName, ...job, usage: { month: usage.month, toolCalls: usage.count, monthlyLimit: usage.monthlyLimit }, requestId });
}

async function handleMcp(req, res, requestId) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'MCP endpoint requires POST.' }, requestId });
  }
  const auth = await authenticate(req, redis);
  const body = parseJsonObject(await readJson(req));
  const id = body.id ?? null;
  const respond = (result) => sendJson(res, 200, { jsonrpc: '2.0', id, result });
  const fail = (code, message, data = {}) => sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message, ...data } });

  if (body.method === 'initialize') {
    return respond({ protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'arix-tool', version: '1.0.0' } });
  }
  if (typeof body.method === 'string' && body.method.startsWith('notifications/')) return sendJson(res, 202, {});
  if (body.method === 'ping') return respond({});
  if (body.method === 'tools/list') {
    const tools = publicToolList().map((tool) => ({ name: tool.name, description: `${tool.description}${tool.requiresRunner ? ' Execution requires the connected Docker worker.' : ''}`, inputSchema: tool.inputSchema }));
    tools.push({ name: 'arix_job_status', description: 'Check the status and result of an asynchronous Arix Tool job.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] } });
    return respond({ tools });
  }
  if (body.method === 'tools/call') {
    const name = body.params?.name;
    const args = body.params?.arguments ?? {};
    if (name === 'arix_job_status') {
      try {
        const parsedArgs = parseJsonObject(args);
        const job = await readJob(redis, String(parsedArgs.jobId || ''), auth.record.id);
        return respond({ content: [{ type: 'text', text: JSON.stringify(job) }], structuredContent: job });
      } catch (error) {
        return fail(error.status || -32603, error.message || 'Could not fetch job status.');
      }
    }
    if (!safeToolName(name) || !TOOL_BY_NAME.has(name)) return fail(-32602, 'Unknown tool name.');
    try {
      const tool = TOOL_BY_NAME.get(name);
      const parsedArgs = parseJsonObject(args);
      if (name === 'code_signing_integrity_checker') {
        const secret = process.env.ARIX_SIGNING_SECRET;
        if (!secret || secret.length < 32) return fail(503, 'ARIX_SIGNING_SECRET must be configured with at least 32 characters.');
      }
      let useFallback = false;
      if (tool.requiresRunner) {
        const heartbeat = await readRunnerHeartbeat(redis);
        if (!heartbeat.online) {
          if (canRunInServerlessFallback(name, parsedArgs)) {
            useFallback = true;
          } else {
            const offline = runnerOfflineError();
            return fail(503, offline.message, { setupCommand: offline.setupCommand, noJobQueued: true, charged: false });
          }
        } else {
          if (parsedArgs.allowNetwork === true && auth.record.networkAllowed !== true) return fail(403, 'This API key does not have network permission.');
          const queueDepth = await readQueueDepth(redis);
          const queueLimit = positiveInt(process.env.ARIX_MAX_QUEUE_DEPTH, 100);
          if (queueDepth >= queueLimit) return fail(429, `Execution queue is full (${queueDepth}/${queueLimit}). Retry when jobs finish.`);
        }
      }
      const usage = await consumeQuota(redis, auth.record, auth.digest);
      let result;
      if (name === 'file_system_manager') result = await fileSystemTool(redis, auth.record.id, parsedArgs);
      else if (name === 'code_signing_integrity_checker') result = codeSigningIntegrity(parsedArgs);
      else if (useFallback) result = await runInServerlessFallback(redis, auth.record.id, name, parsedArgs);
      else {
        const job = await enqueueToolJob(redis, auth, name, parsedArgs, process.env, { preflightComplete: true });
        result = { ...job, status: 'queued' };
      }
      const payload = { tool: name, result, usage: { month: usage.month, toolCalls: usage.count } };
      return respond({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload });
    } catch (error) {
      return fail(error.status || -32603, error.message || 'Tool call failed.', {
        ...(error.setupCommand ? { setupCommand: error.setupCommand } : {}),
        ...(error.noJobQueued ? { noJobQueued: true } : {}),
        ...(error.charged === false ? { charged: false } : {})
      });
    }
  }
  return fail(-32601, `Method not found: ${String(body.method || '')}`);
}

export async function handler(req, res) {
  const requestId = withRequestId(req, res);
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }
  const path = pathOf(req);
  const parts = path.split('/').filter(Boolean);
  try {
    if (path === '/api/v1/health' && req.method === 'GET') {
      const queueLimit = positiveInt(process.env.ARIX_MAX_QUEUE_DEPTH, 100);
      if (!redis.configured) {
        return sendJson(res, 503, { service: 'arix-tool', version: '1.0.0', status: 'configuration_required', redis: 'not_configured', runner: { online: false, state: 'unknown', required: true, setupCommand: RUNNER_SETUP_COMMAND, requiresDockerHost: true }, queue: { depth: 0, limit: queueLimit }, toolCount: TOOL_BY_NAME.size, requestId });
      }
      try {
        const [redisStatus, runner, queueDepth] = await Promise.all([
          redis.ping(),
          readRunnerHeartbeat(redis),
          readQueueDepth(redis)
        ]);
        const healthy = redisStatus === 'PONG';
        return sendJson(res, healthy ? 200 : 503, { service: 'arix-tool', version: '1.0.0', status: healthy ? 'ok' : 'degraded', redis: redisStatus, runner, execution: { mode: runner.online ? 'docker-worker' : 'serverless-with-worker-required-capabilities', setupCommand: RUNNER_SETUP_COMMAND }, queue: { depth: queueDepth, limit: queueLimit }, toolCount: TOOL_BY_NAME.size, requestId });
      } catch (healthError) {
        return sendJson(res, 503, { service: 'arix-tool', version: '1.0.0', status: 'degraded', redis: 'unreachable', redisError: healthError.code || 'REDIS_ERROR', runner: { online: false, state: 'unknown', required: true, setupCommand: RUNNER_SETUP_COMMAND, requiresDockerHost: true }, queue: { depth: 0, limit: queueLimit }, toolCount: TOOL_BY_NAME.size, requestId });
      }
    }
    if (path === '/api/v1/tools' && req.method === 'GET') return sendJson(res, 200, { tools: publicToolList(), count: TOOL_BY_NAME.size });
    if (path === '/api/v1/openapi.json' && req.method === 'GET') {
      return sendJson(res, 200, buildOpenApi());
    }
    if (path === '/api/mcp') return await handleMcp(req, res, requestId);
    if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'admin') return await handleAdmin(req, res, parts);
    if (path === '/api/v1/usage' && req.method === 'GET') {
      const auth = await authenticate(req, redis);
      return sendJson(res, 200, { usage: await getUsage(redis, auth.record, auth.digest) });
    }
    if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'jobs' && parts.length === 4 && req.method === 'GET') {
      const auth = await authenticate(req, redis);
      return sendJson(res, 200, { job: await readJob(redis, parts[3], auth.record.id) });
    }
    if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'tools' && parts.length === 4 && req.method === 'POST') {
      return await toolCall(req, res, parts[3], requestId);
    }
    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found.' }, requestId });
  } catch (error) {
    const status = Number(error?.status) || (error?.code?.startsWith('REDIS_') ? 503 : 500);
    if (status >= 500) console.error(JSON.stringify({ level: 'error', requestId, code: error?.code || 'INTERNAL_ERROR' }));
    return sendJson(res, status, errorPayload(error, requestId), error?.retryAfter ? { 'Retry-After': error.retryAfter } : {});
  }
}

function buildOpenApi() {
  const paths = {
    '/api/v1/health': { get: { summary: 'Service and runner health', responses: { '200': { description: 'Health state' } } } },
    '/api/v1/tools': { get: { summary: 'List available tools', responses: { '200': { description: 'Tool catalog' } } } },
    '/api/v1/admin/keys': { post: { summary: 'Issue a developer API key directly', responses: { '201': { description: 'Created API key' } } } },
    '/api/v1/usage': { get: { security: [{ bearerAuth: [] }], summary: 'Developer usage', responses: { '200': { description: 'Usage metrics' } } } },
    '/api/v1/tools/{toolName}': { post: { security: [{ bearerAuth: [] }], summary: 'Invoke an Arix Tool', parameters: [{ in: 'path', name: 'toolName', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '200': { description: 'Synchronous result' }, '202': { description: 'Asynchronous job accepted' }, '503': { description: 'Execution worker offline' } } } },
    '/api/v1/jobs/{jobId}': { get: { security: [{ bearerAuth: [] }], summary: 'Poll a job', parameters: [{ in: 'path', name: 'jobId', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Job state' } } } },
    '/api/mcp': { post: { security: [{ bearerAuth: [] }], summary: 'MCP JSON-RPC endpoint', responses: { '200': { description: 'MCP response' } } } }
  };
  return { openapi: '3.1.0', info: { title: 'Arix Tool API', version: '1.0.0', description: 'AI-first developer tools API.' }, servers: [{ url: '/' }], components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } }, paths };
}

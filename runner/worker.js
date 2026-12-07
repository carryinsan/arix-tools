import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RedisClient, redisKey } from '../lib/redis.js';
import { persistWorkspace } from '../lib/files.js';
import { positiveInt } from '../lib/validation.js';

const execFileAsync = promisify(execFile);
const redis = new RedisClient();
const runnerId = process.env.ARIX_RUNNER_ID || `arix-runner-${process.pid}`;
const image = process.env.ARIX_RUNNER_IMAGE || 'arix-tool-sandbox:latest';
const dataDir = path.resolve(process.env.ARIX_RUNNER_DATA_DIR || './.runner-data');
const hostUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
const hostGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
const sandboxUid = positiveInt(process.env.ARIX_SANDBOX_UID, hostUid === 0 ? 1000 : hostUid, { min: 0 });
const sandboxGid = positiveInt(process.env.ARIX_SANDBOX_GID, hostUid === 0 ? 1000 : hostGid, { min: 0 });
const workerIsRoot = hostUid === 0;
const queueKey = redisKey('jobs', 'queue');
const processingKey = redisKey('jobs', 'processing');
const heartbeatKey = redisKey('runner', 'heartbeat');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let shuttingDown = false;
process.on('SIGINT', () => { shuttingDown = true; console.log('Received SIGINT; finishing current job before exit.'); });
process.on('SIGTERM', () => { shuttingDown = true; console.log('Received SIGTERM; finishing current job before exit.'); });

async function docker(args, options = {}) {
  return execFileAsync('docker', args, { timeout: options.timeout || 15000, maxBuffer: 1024 * 1024 });
}

async function ensureDocker() {
  await docker(['info', '--format', '{{.ServerVersion}}']);
  const { stdout } = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
  if (!stdout.trim()) throw new Error(`Docker image ${image} is not available. Build runner/Dockerfile first.`);
}

async function heartbeat() {
  const payload = { runnerId, at: Date.now(), image, version: '1.0.0' };
  await redis.setJson(heartbeatKey, payload, positiveInt(process.env.ARIX_RUNNER_HEARTBEAT_TTL, 30));
}

async function writeJobManifest(folder, job) {
  const jobFile = path.join(folder, '.arix-job.json');
  await fs.writeFile(jobFile, JSON.stringify(job), { mode: 0o600 });
  if (workerIsRoot) await fs.chown(jobFile, sandboxUid, sandboxGid);
  await fs.chmod(jobFile, 0o600);
}

async function makeWorkspace(job) {
  const keyId = String(job.keyId || '').replace(/[^a-f0-9]/gi, '').slice(0, 40);
  const projectId = String(job.projectId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default';
  if (!keyId) throw new Error('Job does not contain a valid key id.');
  const folder = path.resolve(dataDir, 'workspaces', keyId, projectId);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  if (workerIsRoot) await fs.chown(folder, sandboxUid, sandboxGid);
  await fs.chmod(folder, 0o700);
  const ignored = new Set(['node_modules', '.git', '.venv', '__pycache__', 'dist', 'build', '.cache', '.pytest_cache', 'coverage']);
  const keep = new Set(Object.keys(job.files || {}));
  async function removeStale(directory, prefix = '') {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name === '.arix-job.json') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await removeStale(absolute, relative);
      else if (entry.isFile() && !keep.has(relative)) await fs.rm(absolute, { force: true });
    }
  }
  await removeStale(folder);
  const folderPrefix = folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`;
  for (const [relative, content] of Object.entries(job.files || {})) {
    const clean = String(relative).replace(/\\/g, '/');
    if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.split('/').some((part) => !part || part === '.' || part === '..')) continue;
    if (typeof content !== 'string') continue;
    const destination = path.resolve(folder, clean);
    if (!destination.startsWith(folderPrefix)) continue;
    let directory = folder;
    for (const segment of path.dirname(clean).split('/').filter((part) => part && part !== '.')) {
      directory = path.join(directory, segment);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      if (workerIsRoot) await fs.chown(directory, sandboxUid, sandboxGid);
      await fs.chmod(directory, 0o700);
    }
    await fs.writeFile(destination, content, { mode: 0o600 });
    if (workerIsRoot) await fs.chown(destination, sandboxUid, sandboxGid);
    await fs.chmod(destination, 0o600);
  }
  await writeJobManifest(folder, job);
  return folder;
}

async function runSandbox(job, folder) {
  const name = `arix-job-${job.id}`;
  const network = job.input?.allowNetwork === true ? 'bridge' : 'none';
  const args = [
    'run', '--rm', '--name', name,
    '--network', network,
    '--cpus', '0.75', '--memory', '512m', '--memory-swap', '512m', '--pids-limit', '64',
    '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--user', `${sandboxUid}:${sandboxGid}`,
    '--env', 'HOME=/tmp', '--env', 'npm_config_cache=/tmp/.npm',
    '--ulimit', 'nofile=512:512',
    '--mount', `type=bind,src=${folder},dst=/workspace,rw`,
    '--workdir', '/workspace', image,
    'node', '/opt/arix/execute.mjs'
  ];
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  // A 2 MB workspace can expand when JSON-escaped; reserve 16 MB for the full result.
  child.stdout.on('data', (chunk) => { if (stdout.length < 16 * 1024 * 1024) stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { if (stderr.length < 60000) stderr += chunk.toString(); });
  const timeoutMs = positiveInt(job.input?.timeoutMs, 30000, { min: 1000, max: 60000 });
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    docker(['kill', name], { timeout: 3000 }).catch(() => {});
  }, timeoutMs + 5000);
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  }).finally(() => clearTimeout(timer));
  let parsed;
  try { parsed = JSON.parse(stdout.trim()); } catch {
    throw new Error(`Sandbox returned no valid result (exit ${exitCode}). ${stderr.slice(0, 1500) || stdout.slice(0, 1500)}`);
  }
  if (!parsed.success) throw new Error(parsed.error?.message || 'Sandbox execution failed.');
  return { result: parsed.result, updatedFiles: parsed.updatedFiles || {}, containerExitCode: exitCode, stderr: stderr.slice(0, 4000) };
}

async function processManager(job) {
  const input = job.input || {};
  const action = String(input.action || 'start');
  const id = String(input.processId || job.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || job.id;
  const safeKey = String(job.keyId || '').replace(/[^a-f0-9]/gi, '').slice(0, 10);
  const safeProject = String(job.projectId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'default';
  const name = `arix-proc-${safeKey}-${safeProject}-${id}`;
  const recordKey = redisKey('process', job.keyId, safeProject, id);
  if (action === 'start') {
    if (!input.command || typeof input.command !== 'string' || !input.command.trim()) throw new Error('command is required for process_manager start.');
    if (await redis.getJson(recordKey)) throw new Error(`Process ${id} already exists for this API key.`);
    const folder = await makeWorkspace(job);
    const args = [
      'run', '-d', '--name', name, '--restart=no',
      '--network', input.allowNetwork === true ? 'bridge' : 'none',
      '--cpus', '0.5', '--memory', '256m', '--memory-swap', '256m', '--pids-limit', '48',
      '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m',
      '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--user', `${sandboxUid}:${sandboxGid}`,
      '--env', 'HOME=/tmp', '--env', 'npm_config_cache=/tmp/.npm',
      '--mount', `type=bind,src=${folder},dst=/workspace,rw`, '--workdir', '/workspace',
      image, '/bin/sh', '-lc', input.command.slice(0, 6000)
    ];
    const created = await docker(args, { timeout: 15000 });
    const procRecord = { id, name, folder, keyId: job.keyId, projectId: safeProject, createdAt: new Date().toISOString(), command: input.command.slice(0, 500) };
    try {
      await redis.setJson(recordKey, procRecord, positiveInt(process.env.ARIX_JOB_TTL_SECONDS, 86400));
      await redis.command('SADD', redisKey('processes', job.keyId, safeProject), id);
    } catch (error) {
      await docker(['rm', '-f', name], { timeout: 10000 }).catch(() => {});
      throw error;
    }
    return { action, processId: id, containerId: created.stdout.trim(), status: 'started', network: input.allowNetwork === true ? 'bridge' : 'none' };
  }
  if (action === 'list') {
    const ids = await redis.command('SMEMBERS', redisKey('processes', job.keyId, safeProject)) || [];
    const processes = [];
    for (const processId of ids) {
      const procRecord = await redis.getJson(redisKey('process', job.keyId, safeProject, processId));
      if (procRecord) processes.push({ id: procRecord.id, name: procRecord.name, createdAt: procRecord.createdAt, command: procRecord.command });
    }
    return { action, processes };
  }
  const procRecord = await redis.getJson(recordKey);
  if (!procRecord) throw new Error(`Process ${id} was not found for this API key.`);
  if (action === 'stop') {
    await docker(['stop', '--time', '3', procRecord.name], { timeout: 10000 }).catch(() => {});
    await docker(['rm', '-f', procRecord.name], { timeout: 10000 }).catch(() => {});
    await redis.command('DEL', recordKey);
    await redis.command('SREM', redisKey('processes', job.keyId, safeProject), id);
    return { action, processId: id, stopped: true };
  }
  if (action === 'status') {
    const state = await docker(['inspect', '--format', '{{.State.Status}}', procRecord.name], { timeout: 5000 }).catch((error) => ({ stdout: `not-found: ${error.message}` }));
    return { action, processId: id, status: state.stdout.trim(), createdAt: procRecord.createdAt };
  }
  throw new Error('process_manager actions: start, status, stop, list.');
}

async function containerRuntime(job, folder) {
  const action = String(job.input?.action || 'capabilities');
  if (action === 'capabilities' || action === 'info') {
    const version = await docker(['version', '--format', '{{.Server.Version}}']);
    const imageInfo = await docker(['image', 'inspect', image, '--format', '{{.Id}}']);
    return { dockerServerVersion: version.stdout.trim(), sandboxImage: image, imageId: imageInfo.stdout.trim(), security: ['network isolation by default', 'read-only root filesystem', 'drop all Linux capabilities', 'no-new-privileges', 'CPU/memory/PID limits'] };
  }
  if (action === 'create') {
    if (typeof job.input?.command !== 'string' || !job.input.command.trim()) throw new Error('command is required for container_runtime create.');
    return processManager({ ...job, input: { ...job.input, action: 'start' } });
  }
  if (action === 'list' || action === 'status' || action === 'stop') {
    return processManager({ ...job, input: { ...job.input, action } });
  }
  if (action === 'run') {
    if (typeof job.input?.command !== 'string' || !job.input.command.trim()) throw new Error('command is required for container_runtime run.');
    const terminalJob = { ...job, tool: 'terminal_executor', input: { ...job.input, action: 'run' } };
    await writeJobManifest(folder, terminalJob);
    return runSandbox(terminalJob, folder);
  }
  throw new Error('container_runtime actions: capabilities, info, create, list, status, stop, run. Arbitrary Docker host control is intentionally not exposed.');
}

async function processJob(job) {
  const now = new Date().toISOString();
  const key = redisKey('job', job.id);
  const ttl = positiveInt(process.env.ARIX_JOB_TTL_SECONDS, 86400);
  job.status = 'running';
  job.updatedAt = now;
  await redis.setJson(key, job, ttl);
  const heartbeatTimer = setInterval(() => heartbeat().catch((error) => console.error(`Heartbeat refresh failed: ${error.message}`)), 10000);
  heartbeatTimer.unref?.();
  let folder;
  try {
    folder = await makeWorkspace(job);
    if (job.tool === 'process_manager') {
      const result = await processManager(job);
      job.result = result;
    } else {
      if (job.tool === 'container_runtime' && String(job.input?.action || 'capabilities') !== 'run') {
        job.result = await containerRuntime(job, folder);
      } else {
        const output = job.tool === 'container_runtime' ? await containerRuntime(job, folder) : await runSandbox(job, folder);
        job.result = output.result;
        if (output.containerExitCode !== 0 && job.result && typeof job.result === 'object') job.result.containerExitCode = output.containerExitCode;
        // Keep the Redis workspace in sync with files changed by formatters/build tools.
        const changedSummary = await persistWorkspace(redis, job.keyId, job.projectId, output.updatedFiles || {});
        job.workspace = changedSummary;
      }
    }
    job.status = 'completed';
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
  } catch (error) {
    job.status = 'failed';
    job.error = { code: error.code || 'RUNNER_EXECUTION_FAILED', message: String(error.message || 'Execution failed.').slice(0, 2000) };
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
  } finally {
    clearInterval(heartbeatTimer);
    if (folder) await fs.rm(path.join(folder, '.arix-job.json'), { force: true }).catch(() => {});
    // Do not expose the original uploaded project files through the job-status endpoint.
    delete job.files;
    delete job.input;
    await redis.setJson(key, job, ttl).catch((error) => console.error(`Failed to persist job ${job.id}: ${error.message}`));
    await redis.command('LREM', processingKey, 1, job.id).catch((error) => console.error(`Failed to dequeue job ${job.id}: ${error.message}`));
  }
}

async function recoverProcessing() {
  // The deployment is intentionally single-worker per Upstash database.
  // A job left in the processing list after a host crash is made retryable.
  const ids = await redis.command('LRANGE', processingKey, 0, -1) || [];
  const ttl = positiveInt(process.env.ARIX_JOB_TTL_SECONDS, 86400);
  for (const id of ids) {
    const job = await redis.getJson(redisKey('job', id));
    if (job && ['running', 'queued'].includes(job.status)) {
      job.status = 'queued';
      job.updatedAt = new Date().toISOString();
      delete job.error;
      await redis.setJson(redisKey('job', id), job, ttl);
      await redis.command('LPUSH', queueKey, id);
    }
    await redis.command('LREM', processingKey, 1, id);
  }
}

async function main() {
  if (!redis.configured) throw new Error('Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the runner environment.');
  await fs.mkdir(dataDir, { recursive: true });
  await ensureDocker();
  await recoverProcessing();
  console.log(`Arix Tool runner ${runnerId} ready with image ${image}`);
  let lastHeartbeat = 0;
  while (!shuttingDown) {
    try {
      if (Date.now() - lastHeartbeat > 10000) {
        await heartbeat();
        lastHeartbeat = Date.now();
      }
      const jobId = await redis.command('RPOPLPUSH', queueKey, processingKey);
      if (!jobId) {
        await sleep(700);
        continue;
      }
      const job = await redis.getJson(redisKey('job', jobId));
      if (!job || job.status !== 'queued') {
        await redis.command('LREM', processingKey, 1, jobId);
        continue;
      }
      await processJob(job);
    } catch (error) {
      console.error(`Runner loop error: ${String(error.message || error).slice(0, 500)}`);
      await recoverProcessing().catch((recoveryError) => console.error(`Queue recovery failed: ${String(recoveryError.message || recoveryError).slice(0, 300)}`));
      await sleep(1500);
    }
  }
  console.log(`Arix Tool runner ${runnerId} stopped cleanly.`);
}

main().catch((error) => {
  console.error(`Arix Tool runner failed to start: ${error.message}`);
  process.exitCode = 1;
});

import { spawn, spawnSync } from 'node:child_process';
import { open, readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RedisClient } from '../lib/redis.js';
import { readRunnerHeartbeat } from '../lib/queue.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, '.runner-data');
const pidFile = path.join(dataDir, 'supervisor.pid');
const logFile = path.join(dataDir, 'supervisor.log');
const supervisorFile = path.join(root, 'scripts', 'runner-supervisor.mjs');
const image = process.env.ARIX_RUNNER_IMAGE || 'arix-tool-sandbox:latest';
const action = process.argv[2] || 'status';
const redis = new RedisClient();

function print(message) {
  process.stdout.write(`${message}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : 'pipe',
    windowsHide: true
  });
  if (result.error) throw new Error(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(`${command} ${args.join(' ')} failed${detail ? `: ${detail}` : ` (exit ${result.status})`}`);
  }
  return result;
}

async function readPid() {
  try {
    const data = JSON.parse(await readFile(pidFile, 'utf8'));
    return Number.isInteger(data.pid) && data.pid > 0 ? data.pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function getHeartbeat() {
  try {
    const status = await readRunnerHeartbeat(redis);
    return { redis: await redis.ping(), ...status };
  } catch (error) {
    return { redis: 'unreachable', online: false, state: 'unknown', error: error.code || error.message };
  }
}

async function start() {
  await mkdir(dataDir, { recursive: true });
  const existingPid = await readPid();
  if (isAlive(existingPid)) {
    print(`Arix Tool supervisor is already running (PID ${existingPid}).`);
    return status();
  }

  const activeHeartbeat = await readRunnerHeartbeat(redis).catch(() => null);
  if (activeHeartbeat?.online) {
    print(`A worker already has a fresh Redis heartbeat (${activeHeartbeat.runnerId || 'remote worker'}); not starting a duplicate consumer.`);
    return status();
  }

  print('Checking Docker Engine...');
  run('docker', ['info'], { inherit: true });
  print(`Building sandbox image ${image} (first build downloads runtime packages)...`);
  run('docker', ['build', '-t', image, '-f', 'runner/Dockerfile', 'runner/'], { inherit: true });

  const logHandle = await open(logFile, 'a');
  const logFd = logHandle.fd;
  let child;
  try {
    child = spawn(process.execPath, [supervisorFile], {
      cwd: root,
      env: { ...process.env, ARIX_RUNNER_IMAGE: image },
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true
    });
  } finally {
    await logHandle.close();
  }
  if (!child.pid) throw new Error('Could not start the background worker supervisor.');
  child.unref();
  await writeFile(pidFile, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }, null, 2), 'utf8');
  print(`Started Arix Tool worker supervisor (PID ${child.pid}).`);
  print(`Worker log: ${path.relative(root, logFile)}`);

  // Give the supervisor a moment to start its first worker process.
  await new Promise((resolve) => setTimeout(resolve, 1800));
  return status();
}

async function status() {
  const pid = await readPid();
  const running = isAlive(pid);
  const heartbeat = await getHeartbeat();
  print(`Supervisor: ${running ? `running (PID ${pid})` : 'stopped'}`);
  print(`Redis: ${heartbeat.redis}`);
  print(`Execution worker: ${heartbeat.online ? `ONLINE (${heartbeat.runnerId})` : `OFFLINE (${heartbeat.state || 'unknown'})`}`);
  if (heartbeat.heartbeatAgeMs !== undefined && heartbeat.heartbeatAgeMs !== null) {
    print(`Heartbeat age: ${heartbeat.heartbeatAgeMs} ms`);
  }
  if (heartbeat.error) print(`Diagnostic: ${heartbeat.error}`);
  if (!heartbeat.online) print('Start with: npm run runner:up');
  return heartbeat.online;
}

async function stop() {
  const pid = await readPid();
  if (!isAlive(pid)) {
    await rm(pidFile, { force: true });
    print('Arix Tool supervisor is already stopped.');
    return;
  }
  process.kill(pid, 'SIGTERM');
  print(`Sent shutdown signal to supervisor PID ${pid}.`);
  const deadline = Date.now() + 75000;
  while (Date.now() < deadline && isAlive(pid)) await new Promise((resolve) => setTimeout(resolve, 250));
  if (isAlive(pid)) {
    print('The supervisor is still waiting for its current execution to finish. The PID file was kept; run npm run runner:status to check again.');
    return;
  }
  await rm(pidFile, { force: true });
  print('Arix Tool supervisor stopped.');
}

async function logs() {
  try {
    const content = await readFile(logFile, 'utf8');
    const lines = content.split(/\r?\n/).filter(Boolean);
    print(lines.slice(-150).join('\n') || 'No worker logs yet.');
  } catch {
    print('No worker log file exists yet. Run npm run runner:up first.');
  }
}

try {
  if (action === 'up') await start();
  else if (action === 'status') await status();
  else if (action === 'down') await stop();
  else if (action === 'logs') await logs();
  else if (action === 'restart') { await stop(); await start(); }
  else throw new Error('Usage: node scripts/runner-control.mjs <up|status|logs|down|restart>');
} catch (error) {
  console.error(`Runner control error: ${error.message}`);
  process.exitCode = 1;
}

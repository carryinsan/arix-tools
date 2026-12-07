import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const worker = path.join(root, 'runner', 'worker.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let shuttingDown = false;
let activeWorker = null;

function requestShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`[supervisor] received ${signal}; stopping worker cleanly\n`);
  if (activeWorker && activeWorker.exitCode === null) {
    try { activeWorker.kill('SIGTERM'); } catch { /* process may already have exited */ }
  }
}

process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

while (!shuttingDown) {
  process.stdout.write('[supervisor] starting execution worker\n');
  activeWorker = spawn(process.execPath, [worker], {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
    windowsHide: true
  });

  const outcome = await new Promise((resolve) => {
    activeWorker.once('error', (error) => resolve({ error }));
    activeWorker.once('exit', (code, signal) => resolve({ code, signal }));
  });
  activeWorker = null;

  if (outcome.error) process.stderr.write(`[supervisor] worker could not start: ${outcome.error.message}\n`);
  else process.stderr.write(`[supervisor] worker exited (code=${outcome.code}, signal=${outcome.signal || 'none'})\n`);

  if (!shuttingDown) {
    process.stdout.write('[supervisor] restarting worker in 3 seconds\n');
    await sleep(3000);
  }
}

process.stdout.write('[supervisor] stopped\n');

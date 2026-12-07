import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../lib/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignored = new Set(['.git', 'node_modules', '.runner-data']);
const sourceFiles = [];
async function walk(folder) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const absolute = path.join(folder, entry.name);
    if (entry.isDirectory()) await walk(absolute);
    else if ((entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) && !entry.name.endsWith('.test.js')) sourceFiles.push(absolute);
  }
}
await walk(root);
for (const file of sourceFiles) execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
if (TOOLS.length !== 33) throw new Error(`Expected 33 coding tools, found ${TOOLS.length}.`);
if (new Set(TOOLS.map((tool) => tool.name)).size !== TOOLS.length) throw new Error('Duplicate tool names detected.');

const executorSource = await readFile(path.join(root, 'runner', 'execute.mjs'), 'utf8');
const workerSource = await readFile(path.join(root, 'runner', 'worker.js'), 'utf8');
const handlerSource = await readFile(path.join(root, 'lib', 'handler.js'), 'utf8');
for (const tool of TOOLS) {
  if (tool.requiresRunner) {
    const hasExecutorCase = executorSource.includes(`case '${tool.name}'`);
    const hasWorkerSpecialCase = tool.name === 'process_manager' && workerSource.includes("job.tool === 'process_manager'");
    if (!hasExecutorCase && !hasWorkerSpecialCase) throw new Error(`No worker dispatch implementation for ${tool.name}.`);
  } else if (!handlerSource.includes(tool.name)) {
    throw new Error(`No direct API handler implementation for ${tool.name}.`);
  }
}

console.log(`Arix Tool self-check passed: ${sourceFiles.length} JavaScript files parsed; ${TOOLS.length} capabilities registered and all execution paths mapped.`);

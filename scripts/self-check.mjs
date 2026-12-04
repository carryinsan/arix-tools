import { readdir } from 'node:fs/promises';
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
console.log(`Arix Tool self-check passed: ${sourceFiles.length} JavaScript files parsed; ${TOOLS.length} capabilities registered.`);

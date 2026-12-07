import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

const execFileAsync = promisify(execFile);
const ROOT = '/workspace';
const MAX_OUTPUT = 60000;
const require = createRequire(import.meta.url);

function safePath(value) {
  const raw = String(value || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.includes('\0') || raw.split('/').some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe workspace path: ${raw}`);
  }
  return raw;
}

function stringList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('Expected an array of strings.');
  return value.map((item) => String(item));
}

async function writeWorkspaceFile(relativePath, content) {
  const safe = safePath(relativePath);
  const destination = path.join(ROOT, safe);
  if (!destination.startsWith(`${ROOT}/`)) throw new Error('Workspace path escaped root.');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, content, 'utf8');
  return safe;
}

async function run(command, args = [], options = {}) {
  const rawTimeout = Number(options.timeoutMs || 30000);
  const timeout = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 30000, 1000), 60000);
  try {
    const result = await execFileAsync(command, args, {
      cwd: options.cwd || ROOT,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ...(options.env || {}) }
    });
    return { exitCode: 0, stdout: String(result.stdout || '').slice(0, MAX_OUTPUT), stderr: String(result.stderr || '').slice(0, MAX_OUTPUT) };
  } catch (error) {
    return {
      exitCode: Number.isInteger(error.code) ? error.code : (error.killed ? 124 : 1),
      stdout: String(error.stdout || '').slice(0, MAX_OUTPUT),
      stderr: String(error.stderr || error.message || '').slice(0, MAX_OUTPUT),
      timedOut: Boolean(error.killed)
    };
  }
}

async function writeWorkspace(files = {}) {
  for (const [relative, content] of Object.entries(files)) {
    const safe = safePath(relative);
    if (typeof content !== 'string') continue;
    const destination = path.join(ROOT, safe);
    if (!destination.startsWith(`${ROOT}/`)) throw new Error('Workspace path escaped root.');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content, { mode: 0o644 });
  }
}

async function listWorkspaceFiles() {
  const files = {};
  const ignored = new Set(['node_modules', '.git', '.venv', '__pycache__', 'dist', 'build', '.cache', '.pytest_cache', 'coverage']);
  let total = 0;
  async function walk(folder, prefix = '') {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name === '.arix-job.json') continue;
      const absolute = path.join(folder, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) {
        const stat = await fs.stat(absolute);
        if (stat.size > 262144 || total + stat.size > 2097152) continue;
        const content = await fs.readFile(absolute, 'utf8').catch(() => null);
        if (content !== null) {
          files[relative] = content;
          total += stat.size;
        }
      }
    }
  }
  await walk(ROOT);
  return files;
}

function requireNetwork(job, action = 'This action') {
  if (job.input.allowNetwork !== true) throw new Error(`${action} needs network access. Set allowNetwork=true and use an API key that has network permission.`);
}

function mainFile(input, defaultName) {
  const value = String(input.path || input.filename || defaultName);
  return safePath(value);
}

async function projectPython() {
  const candidate = path.join(ROOT, '.venv', 'bin', 'python');
  return await fs.access(candidate).then(() => candidate).catch(() => 'python');
}

async function projectPip() {
  const candidate = path.join(ROOT, '.venv', 'bin', 'pip');
  return await fs.access(candidate).then(() => candidate).catch(() => 'pip');
}

async function ensureProjectVenv() {
  const python = path.join(ROOT, '.venv', 'bin', 'python');
  const exists = await fs.access(python).then(() => true).catch(() => false);
  if (!exists) {
    const result = await run('python3', ['-m', 'venv', '--system-site-packages', '.venv'], { timeoutMs: 30000 });
    if (result.exitCode !== 0) throw new Error(`Could not create project Python environment: ${result.stderr || result.stdout}`);
  }
  return { python, pip: path.join(ROOT, '.venv', 'bin', 'pip') };
}

async function terminal(input) {
  const command = String(input.command || 'pwd');
  if (command.length > 6000) throw new Error('Command exceeds 6000 characters.');
  const result = await run('/bin/sh', ['-lc', command], { timeoutMs: input.timeoutMs });
  return { ...result, isolation: { network: input.allowNetwork === true ? 'bridge' : 'none', filesystem: 'workspace-only writable; root filesystem read-only' } };
}

async function pythonRuntime(input) {
  const file = mainFile(input, 'main.py');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  return { file, ...(await run(await projectPython(), [file], { timeoutMs: input.timeoutMs })) };
}

async function javascriptRuntime(input) {
  const file = mainFile(input, 'main.js');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  return { file, ...(await run('node', [file], { timeoutMs: input.timeoutMs })) };
}

async function browserRuntime(input) {
  const target = String(input.url || '').trim();
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('url must be a valid http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('url must be an http:// or https:// URL.');
  const parsedHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsedHost);
  if (!local) {
    requireNetwork({ input }, 'Browser navigation to a non-local target');
    await resolvePublicHost(parsed.hostname);
  }
  let serverProcess;
  try {
    if (input.command && local) {
      serverProcess = spawn('/bin/sh', ['-lc', String(input.command).slice(0, 6000)], { cwd: ROOT, stdio: 'ignore', env: process.env });
      let ready = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        if (serverProcess.exitCode !== null) throw new Error('The supplied local server command exited before the URL became ready.');
        try {
          const response = await fetch(target, { signal: AbortSignal.timeout(700) });
          if (response.status > 0) { ready = true; break; }
        } catch { /* wait for local server startup */ }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!ready) throw new Error('The local server did not become ready within 10 seconds.');
    }
    const { chromium } = require('/usr/local/lib/node_modules/playwright');
    const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      // Check every browser request (including redirects/subresources) so the browser
      // cannot be used as an unrestricted private-network/metadata fetcher.
      await page.route('**/*', async (route) => {
        try {
          const requestUrl = new URL(route.request().url());
          if (!['http:', 'https:'].includes(requestUrl.protocol)) return route.continue();
          const requestHost = requestUrl.hostname.replace(/^\[|\]$/g, '');
          const requestIsLocal = ['localhost', '127.0.0.1', '::1'].includes(requestHost);
          if (requestIsLocal) return route.continue();
          requireNetwork({ input }, 'Browser request to a non-local target');
          await resolvePublicHost(requestHost);
          return route.continue();
        } catch {
          return route.abort('blockedbyclient');
        }
      });
      const consoleErrors = [];
      page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500)); });
      page.on('pageerror', (error) => consoleErrors.push(error.message.slice(0, 500)));
      const response = await page.goto(target, { waitUntil: input.waitUntil || 'domcontentloaded', timeout: Math.min(Math.max(Number(input.timeoutMs || 20000), 1000), 60000) });
      const result = { url: page.url(), status: response?.status() ?? null, title: await page.title(), consoleErrors: consoleErrors.slice(0, 30) };
      if (input.screenshot === true) {
        const buffer = await page.screenshot({ type: 'png', fullPage: false });
        result.screenshotBase64 = buffer.toString('base64').slice(0, 120000);
        result.screenshotTruncated = buffer.length > 90000;
      }
      if (input.selector) result.selectorCount = await page.locator(String(input.selector)).count();
      return result;
    } finally {
      await browser.close();
    }
  } finally {
    if (serverProcess && serverProcess.exitCode === null) serverProcess.kill('SIGTERM');
  }
}

async function compiler(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const action = String(input.action || 'check').toLowerCase();
  if (!['check', 'compile'].includes(action)) throw new Error('compiler_engine action must be check or compile.');
  const file = mainFile(input, ({ python: 'main.py', typescript: 'main.ts', java: 'Main.java', c: 'main.c', cpp: 'main.cpp' })[language] || 'main.js');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  const outputDir = safePath(String(input.outDir || 'build'));
  if (action === 'compile' && ['typescript', 'java', 'c', 'cpp'].includes(language)) await fs.mkdir(path.join(ROOT, outputDir), { recursive: true });
  let result;
  if (language === 'javascript') {
    if (action === 'compile') throw new Error('JavaScript is JIT-compiled by Node.js; use javascript_runtime to execute it or compiler_engine action=check for syntax validation.');
    result = await run('node', ['--check', file], { timeoutMs: input.timeoutMs });
  } else if (language === 'typescript') {
    result = await run('tsc', ['--target', 'ES2022', '--module', 'ES2022', '--skipLibCheck', ...(action === 'check' ? ['--noEmit'] : ['--outDir', outputDir]), file], { timeoutMs: input.timeoutMs });
  } else if (language === 'python') {
    result = await run('python', ['-m', 'py_compile', file], { timeoutMs: input.timeoutMs });
  } else if (language === 'java') {
    result = await run('javac', [...(action === 'compile' ? ['-d', outputDir] : []), file], { timeoutMs: input.timeoutMs });
  } else if (language === 'c' || language === 'cpp') {
    const compilerBin = language === 'c' ? 'gcc' : 'g++';
    const args = action === 'check' ? ['-Wall', '-Wextra', '-fsyntax-only', file] : ['-Wall', '-Wextra', file, '-o', `${outputDir}/main`];
    result = await run(compilerBin, args, { timeoutMs: input.timeoutMs });
  } else {
    throw new Error('Supported languages: javascript, typescript, python, java, c, cpp.');
  }
  return { language, action, file, outputDir: action === 'compile' ? (language === 'python' ? '__pycache__' : language === 'javascript' ? null : outputDir) : null, ...result };
}

async function transpile(input) {
  const file = mainFile(input, 'main.ts');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  const outDir = safePath(String(input.outDir || 'dist'));
  const result = await run('tsc', [file, '--target', 'ES2022', '--module', 'ES2022', '--outDir', outDir, '--skipLibCheck'], { timeoutMs: input.timeoutMs });
  const outputFile = path.join(ROOT, outDir, `${path.basename(file, path.extname(file))}.js`);
  const output = await fs.readFile(outputFile, 'utf8').catch(() => null);
  return { ...result, outputPath: output ? `${outDir}/${path.basename(outputFile)}` : null, output };
}

function validatePackages(rawList) {
  const packages = rawList.map((pkg) => String(pkg).trim()).filter(Boolean);
  for (const pkg of packages) {
    if (pkg.startsWith('-') || pkg.length > 200 || /[\0\r\n]/.test(pkg)) {
      throw new Error(`Invalid package specifier: ${pkg}`);
    }
  }
  return packages;
}

async function packageManager(input) {
  const manager = String(input.manager || 'npm').toLowerCase();
  const action = String(input.action || 'list').toLowerCase();
  const rawPackages = Array.isArray(input.packages) ? input.packages : (input.package ? [input.package] : []);
  const packages = validatePackages(rawPackages);
  if (['install', 'remove', 'add', 'uninstall', 'ci'].includes(action)) requireNetwork({ input }, 'Package installation/removal');
  if (manager === 'npm') {
    if (action === 'list') return run('npm', ['ls', '--depth=0', '--json'], { timeoutMs: input.timeoutMs });
    if (action === 'install' || action === 'add') return run('npm', ['install', ...(packages.length ? ['--', ...packages] : [])], { timeoutMs: input.timeoutMs });
    if (action === 'remove' || action === 'uninstall') {
      if (!packages.length) throw new Error('Provide at least one package name to remove.');
      return run('npm', ['uninstall', '--', ...packages], { timeoutMs: input.timeoutMs });
    }
    if (action === 'ci') return run('npm', ['ci'], { timeoutMs: input.timeoutMs });
  }
  if (manager === 'pip' || manager === 'python') {
    if (action === 'list') return run(await projectPip(), ['list', '--format=json'], { timeoutMs: input.timeoutMs });
    if (action === 'install' || action === 'add' || action === 'remove' || action === 'uninstall') {
      if (!packages.length) throw new Error(`Provide at least one package name for pip ${action}.`);
      const environment = await ensureProjectVenv();
      if (action === 'install' || action === 'add') return run(environment.pip, ['install', ...packages], { timeoutMs: input.timeoutMs });
      return run(environment.pip, ['uninstall', '-y', ...packages], { timeoutMs: input.timeoutMs });
    }
  }
  throw new Error('Supported package manager actions: npm install/remove/list/ci; pip install/remove/list.');
}

async function dependencies(input) {
  const manager = String(input.manager || 'npm').toLowerCase();
  const action = String(input.action || 'check').toLowerCase();
  if (!['check', 'resolve'].includes(action)) throw new Error('dependency_resolver action must be check or resolve.');
  if (action === 'resolve') requireNetwork({ input }, 'Dependency resolution against package registries');
  if (manager === 'npm') {
    if (action === 'check') return run('npm', ['ls', '--all', '--json'], { timeoutMs: input.timeoutMs });
    const packages = validatePackages(Array.isArray(input.packages) ? input.packages : []);
    return run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', ...(packages.length ? ['--', ...packages] : [])], { timeoutMs: input.timeoutMs });
  }
  if (manager === 'pip' || manager === 'python') {
    if (action === 'check') return run(await projectPip(), ['check'], { timeoutMs: input.timeoutMs });
    const report = 'arix-tool-resolution-report.json';
    const manifest = typeof input.manifest === 'string' && input.manifest ? safePath(input.manifest) : null;
    const packages = validatePackages(Array.isArray(input.packages) ? input.packages : []);
    if (!manifest && !packages.length) throw new Error('For Python resolution, provide manifest (for example requirements.txt) or packages.');
    const args = ['install', '--dry-run', '--ignore-installed', '--report', report, ...(manifest ? ['-r', manifest] : packages)];
    const resolution = await run(await projectPip(), args, { timeoutMs: input.timeoutMs });
    if (resolution.exitCode !== 0) return resolution;
    const reportJson = await fs.readFile(path.join(ROOT, report), 'utf8').then((value) => JSON.parse(value)).catch(() => null);
    return { ...resolution, reportPath: report, resolvedInstall: reportJson?.install || null };
  }
  throw new Error('manager must be npm or pip.');
}

async function formatter(input) {
  const manager = String(input.language || 'javascript').toLowerCase();
  const files = Array.isArray(input.files) ? input.files.map(safePath) : [];
  const paths = files.length ? files : [mainFile(input, manager === 'python' ? 'main.py' : 'main.js')];
  if (typeof input.code === 'string' && !files.length) await writeWorkspaceFile(paths[0], input.code);
  const check = input.action === 'check';
  if (manager === 'python') return run('ruff', ['format', ...(check ? ['--check'] : []), ...paths], { timeoutMs: input.timeoutMs });
  return run('prettier', [...(check ? ['--check'] : ['--write']), '--ignore-unknown', ...paths], { timeoutMs: input.timeoutMs });
}

async function linter(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const files = Array.isArray(input.files) && input.files.length ? input.files.map(safePath) : [mainFile(input, language === 'python' ? 'main.py' : 'main.js')];
  if (typeof input.code === 'string' && !input.files) await writeWorkspaceFile(files[0], input.code);
  if (language === 'python') return run('ruff', ['check', ...files], { timeoutMs: input.timeoutMs });
  const isTypeScript = language === 'typescript' || files.some((file) => /\.tsx?$/.test(file));
  const parserArgs = isTypeScript ? ['--parser', '/usr/local/lib/node_modules/@typescript-eslint/parser/dist/index.js'] : [];
  return run('eslint', ['--no-config-lookup', '--no-warn-ignored', ...parserArgs, '--rule', 'no-undef:error', '--rule', 'no-unused-vars:warn', ...files], { timeoutMs: input.timeoutMs });
}

async function typeChecker(input) {
  const language = String(input.language || 'typescript').toLowerCase();
  const files = Array.isArray(input.files) && input.files.length ? input.files.map(safePath) : [mainFile(input, language === 'python' ? 'main.py' : 'main.ts')];
  if (typeof input.code === 'string' && !input.files) await writeWorkspaceFile(files[0], input.code);
  if (language === 'python') return run('mypy', files, { timeoutMs: input.timeoutMs });
  return run('tsc', ['--noEmit', '--target', 'ES2022', '--module', 'ES2022', '--skipLibCheck', ...files], { timeoutMs: input.timeoutMs });
}

async function staticAnalyzer(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const files = Array.isArray(input.files) && input.files.length ? input.files.map(safePath) : [mainFile(input, language === 'python' ? 'main.py' : 'main.js')];
  if (typeof input.code === 'string' && !input.files) await writeWorkspaceFile(files[0], input.code);
  if (language === 'python') return run('bandit', ['-q', '-r', ...files], { timeoutMs: input.timeoutMs });
  const isTypeScript = language === 'typescript' || files.some((file) => /\.tsx?$/.test(file));
  const parserArgs = isTypeScript ? ['--parser', '/usr/local/lib/node_modules/@typescript-eslint/parser/dist/index.js'] : [];
  return run('eslint', ['--no-config-lookup', '--no-warn-ignored', ...parserArgs, '--rule', 'no-undef:error', '--rule', 'no-eval:error', '--rule', 'no-implied-eval:error', ...files], { timeoutMs: input.timeoutMs });
}

async function tests(input, mode) {
  const command = input.command;
  if (command) return terminal({ ...input, command: String(command) });
  const args = stringList(input.args);
  if (String(input.language || 'javascript') === 'python') {
    if (mode === 'e2e') requireNetwork({ input }, 'Remote end-to-end tests');
    return run(await projectPython(), ['-m', 'pytest', '-q', ...args], { timeoutMs: input.timeoutMs });
  }
  if (mode === 'e2e') {
    const cli = '/usr/local/lib/node_modules/@playwright/test/cli.js';
    return run('node', [cli, 'test', ...args], { timeoutMs: input.timeoutMs });
  }
  if (mode === 'integration' && input.script) return run('npm', ['run', String(input.script)], { timeoutMs: input.timeoutMs });
  return run('node', ['--test', ...args], { timeoutMs: input.timeoutMs });
}

async function debuggerTool(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const file = mainFile(input, language === 'python' ? 'main.py' : 'main.js');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  if (language === 'python') return { file, ...(await run('python', ['-X', 'dev', '-W', 'default', file], { timeoutMs: input.timeoutMs })) };
  return { file, ...(await run('node', ['--trace-uncaught', '--trace-warnings', file], { timeoutMs: input.timeoutMs })) };
}

async function gitTool(input) {
  const action = String(input.action || 'status');
  if (action === 'init') {
    const initialized = await run('git', ['init'], { timeoutMs: input.timeoutMs });
    await run('git', ['config', 'user.name', 'Arix Tool'], {});
    await run('git', ['config', 'user.email', 'arix-tool@localhost'], {});
    return initialized;
  }
  await run('git', ['config', 'user.name', 'Arix Tool'], {});
  await run('git', ['config', 'user.email', 'arix-tool@localhost'], {});
  if (action === 'status') return run('git', ['status', '--short', '--branch'], { timeoutMs: input.timeoutMs });
  if (action === 'diff') return run('git', ['diff', '--no-ext-diff', '--'], { timeoutMs: input.timeoutMs });
  if (action === 'log') return run('git', ['log', '-n', String(Math.min(Math.max(Number(input.limit || 10), 1), 50)), '--oneline'], { timeoutMs: input.timeoutMs });
  if (action === 'add') return run('git', ['add', '--all'], { timeoutMs: input.timeoutMs });
  if (action === 'commit') {
    await run('git', ['add', '--all'], { timeoutMs: input.timeoutMs });
    return run('git', ['commit', '-m', String(input.message || 'Arix Tool generated changes').slice(0, 160)], { timeoutMs: input.timeoutMs });
  }
  throw new Error('Git actions: init, status, diff, log, add, commit. No remote push is available.');
}

async function diffTool(input) {
  const before = String(input.before || '');
  const after = String(input.after || '');
  if (before.length > 200000 || after.length > 200000) throw new Error('Diff input is limited to 200 KB per side.');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arix-diff-'));
  try {
    const oldFile = path.join(directory, 'before.txt');
    const newFile = path.join(directory, 'after.txt');
    await fs.writeFile(oldFile, before);
    await fs.writeFile(newFile, after);
    const result = await run('diff', ['-u', '--label', String(input.beforeLabel || 'before'), '--label', String(input.afterLabel || 'after'), oldFile, newFile]);
    return { ...result, changed: result.exitCode === 1 };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

async function build(input) {
  const language = String(input.language || 'node').toLowerCase();
  if (input.command) return terminal(input);
  if (language === 'python') return run('python', ['-m', 'compileall', '-q', '.'], { timeoutMs: input.timeoutMs });
  if (language === 'typescript') {
    const hasConfig = await fs.access(path.join(ROOT, 'tsconfig.json')).then(() => true).catch(() => false);
    if (hasConfig) return run('tsc', ['-p', 'tsconfig.json', '--outDir', 'dist'], { timeoutMs: input.timeoutMs });
    const files = (await fs.readdir(ROOT)).filter((name) => name.endsWith('.ts'));
    if (!files.length) throw new Error('No tsconfig.json or root-level TypeScript files were found.');
    return run('tsc', ['--target', 'ES2022', '--module', 'ES2022', '--outDir', 'dist', '--skipLibCheck', ...files], { timeoutMs: input.timeoutMs });
  }
  if (language === 'node' || language === 'javascript') {
    const hasPackage = await fs.access(path.join(ROOT, 'package.json')).then(() => true).catch(() => false);
    if (hasPackage) return run('npm', ['run', 'build', '--if-present'], { timeoutMs: input.timeoutMs });
    const files = (await fs.readdir(ROOT)).filter((name) => name.endsWith('.js') || name.endsWith('.mjs'));
    const results = [];
    for (const file of files) results.push({ file, ...(await run('node', ['--check', file], { timeoutMs: input.timeoutMs })) });
    return { checked: results.length, results };
  }
  throw new Error('Build languages: node, javascript, typescript, python; or supply an explicit command.');
}

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice(7);
      return isIP(mapped) === 4 ? isPublicAddress(mapped) : false;
    }
    const first = Number.parseInt(lower.split(':')[0] || '0', 16);
    return first >= 0x2000 && first <= 0x3fff && !lower.startsWith('2001:db8:');
  }
  return false;
}

async function resolvePublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata' || host === 'metadata.google.internal') {
    throw new Error('API testing cannot target localhost, private hostnames or metadata endpoints.');
  }
  const family = isIP(host);
  const records = family ? [{ address: host, family }] : await lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((record) => !isPublicAddress(record.address))) {
    throw new Error('API testing is restricted to publicly routable IP addresses.');
  }
  return records[0];
}

async function pinnedHttpRequest(url, options, address, timeoutMs) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method: options.method,
      headers: options.headers,
      servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname,
      lookup: (_hostname, _lookupOptions, callback) => callback(null, address.address, address.family),
      timeout: timeoutMs
    }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes <= 12000) chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        truncated: bytes > 12000
      }));
    });
    request.on('timeout', () => request.destroy(new Error('API request timed out.')));
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

async function apiTest(input) {
  requireNetwork({ input }, 'API testing');
  let url;
  try {
    url = new URL(String(input.url || '').trim());
  } catch {
    throw new Error('url must be a valid http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP(S) API URLs are allowed.');
  const address = await resolvePublicHost(url.hostname);
  const method = String(input.method || 'GET').toUpperCase();
  if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) throw new Error('Unsupported HTTP method.');
  const suppliedHeaders = input.headers && typeof input.headers === 'object' ? input.headers : {};
  const headers = {};
  for (const [key, value] of Object.entries(suppliedHeaders)) {
    if (!['host', 'connection', 'content-length', 'transfer-encoding'].includes(key.toLowerCase())) headers[key] = String(value).slice(0, 2000);
  }
  let body;
  if (!['GET', 'HEAD'].includes(method) && input.body !== undefined) {
    body = typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
    if (Buffer.byteLength(body) > 100000) throw new Error('API test request body is limited to 100 KB.');
  }
  const response = await pinnedHttpRequest(url, { method, headers, body }, address, Math.min(Math.max(Number(input.timeoutMs || 15000), 1000), 60000));
  const responseHeaders = Object.fromEntries(Object.entries(response.headers).filter(([key]) => !['set-cookie', 'authorization'].includes(key.toLowerCase())));
  const wanted = Number(input.expectedStatus || 0);
  return { status: response.status, ok: response.status >= 200 && response.status < 300, expectedStatusMatched: wanted ? response.status === wanted : null, resolvedAddress: address.address, headers: responseHeaders, body: response.body, bodyTruncated: response.truncated };
}

async function databaseTest(input) {
  const type = String(input.database || 'sqlite').toLowerCase();
  if (type !== 'sqlite') requireNetwork({ input }, 'Remote database connectivity');
  const script = `import json,sys,sqlite3\nt=sys.argv[1]\nif t=='sqlite':\n c=sqlite3.connect(sys.argv[2] or ':memory:'); cur=c.execute('SELECT 1'); print(json.dumps({'connected':True,'result':cur.fetchone()[0],'engine':'sqlite'})); c.close()\nelif t=='postgres':\n import psycopg\n c=psycopg.connect(sys.argv[2], connect_timeout=8); cur=c.execute('SELECT 1'); print(json.dumps({'connected':True,'result':cur.fetchone()[0],'engine':'postgres'})); c.close()\nelif t=='mysql':\n import pymysql\n from urllib.parse import urlparse\n u=urlparse(sys.argv[2]); c=pymysql.connect(host=u.hostname,port=u.port or 3306,user=u.username,password=u.password,database=u.path.lstrip('/'),connect_timeout=8,read_timeout=8,write_timeout=8); cur=c.cursor(); cur.execute('SELECT 1'); print(json.dumps({'connected':True,'result':cur.fetchone()[0],'engine':'mysql'})); c.close()\nelse: raise SystemExit('database must be sqlite, postgres or mysql')`;
  let connection = String(input.connectionString || input.path || '').trim();
  if (type === 'sqlite') {
    if (connection && connection !== ':memory:') connection = safePath(connection);
  } else if (!connection) throw new Error('connectionString is required for PostgreSQL and MySQL.');
  return run('python', ['-c', script, type, connection], { timeoutMs: input.timeoutMs || 15000 });
}

async function coverage(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const args = stringList(input.args);
  if (language === 'python') {
    const python = await projectPython();
    const runResult = await run(python, ['-m', 'coverage', 'run', '-m', 'pytest', ...args], { timeoutMs: input.timeoutMs });
    const report = await run(python, ['-m', 'coverage', 'report', '-m'], { timeoutMs: input.timeoutMs });
    return { tests: runResult, coverage: report };
  }
  return run('node', ['--experimental-test-coverage', '--test', ...args], { timeoutMs: input.timeoutMs });
}

async function profiler(input) {
  const language = String(input.language || 'javascript').toLowerCase();
  const file = mainFile(input, language === 'python' ? 'main.py' : 'main.js');
  if (typeof input.code === 'string') await writeWorkspaceFile(file, input.code);
  if (language === 'python') {
    const result = await run('python', ['-m', 'cProfile', '-s', 'cumtime', file], { timeoutMs: input.timeoutMs });
    return { ...result, profiler: 'cProfile' };
  }
  const result = await run('node', ['--cpu-prof', file], { timeoutMs: input.timeoutMs });
  return { ...result, profiler: 'Node CPU profiler', profileFiles: (await fs.readdir(ROOT)).filter((name) => name.endsWith('.cpuprofile')) };
}

async function vulnerabilityScan(input) {
  requireNetwork({ input }, 'Advisory database vulnerability scanning');
  const manager = String(input.manager || 'npm').toLowerCase();
  if (manager === 'python' || manager === 'pip') {
    const venvPython = path.join(ROOT, '.venv', 'bin', 'python');
    const hasVenv = await fs.access(venvPython).then(() => true).catch(() => false);
    if (hasVenv) {
      const libraryEntries = await fs.readdir(path.join(ROOT, '.venv', 'lib')).catch(() => []);
      const pythonLibrary = libraryEntries.find((entry) => /^python\d+\.\d+$/.test(entry));
      if (!pythonLibrary) throw new Error('Could not locate the project virtual environment site-packages directory.');
      const sitePackages = path.join(ROOT, '.venv', 'lib', pythonLibrary, 'site-packages');
      return run('pip-audit', ['--format', 'json', '--path', sitePackages], { timeoutMs: input.timeoutMs });
    }
    const requirements = await fs.access(path.join(ROOT, 'requirements.txt')).then(() => true).catch(() => false);
    if (requirements) return run('pip-audit', ['--format', 'json', '-r', 'requirements.txt'], { timeoutMs: input.timeoutMs });
    throw new Error('No project Python virtual environment or requirements.txt was found. Install project dependencies first or add a requirements.txt manifest.');
  }
  return run('npm', ['audit', '--json'], { timeoutMs: input.timeoutMs });
}

async function secretScan(input) {
  const result = await run('detect-secrets', ['scan', '--all-files', '--json'], { timeoutMs: input.timeoutMs });
  return { ...result, note: 'detect-secrets reports detector, file and line metadata; secret values are not intentionally returned.' };
}

async function licenseScan(input) {
  const manager = String(input.manager || 'npm').toLowerCase();
  if (manager === 'python' || manager === 'pip') {
    const script = `import importlib.metadata as metadata,json\nrows=[]\nfor dist in metadata.distributions():\n name=dist.metadata.get('Name') or 'unknown'\n version=dist.version or 'unknown'\n license=dist.metadata.get('License-Expression') or dist.metadata.get('License') or ''\n if not license:\n  license='; '.join(c[10:] for c in (dist.metadata.get_all('Classifier') or []) if c.startswith('License :: ')) or 'UNKNOWN'\n rows.append({'name':name,'version':version,'license':license})\nprint(json.dumps(sorted(rows,key=lambda x:(x['name'].lower(),x['version']))))`;
    return run(await projectPython(), ['-c', script], { timeoutMs: input.timeoutMs });
  }
  return run('license-checker', ['--json', '--production'], { timeoutMs: input.timeoutMs });
}

async function sbom(input) {
  const manager = String(input.manager || 'npm').toLowerCase();
  if (manager === 'python' || manager === 'pip') {
    const freeze = await run(await projectPip(), ['freeze'], { timeoutMs: input.timeoutMs });
    if (freeze.exitCode !== 0) return freeze;
    const requirementsFile = path.join(ROOT, 'arix-tool-sbom-requirements.txt');
    await fs.writeFile(requirementsFile, freeze.stdout, 'utf8');
    return run('cyclonedx-py', ['requirements', 'arix-tool-sbom-requirements.txt', '--output-format', 'JSON', '--output-file', 'sbom-python.cdx.json'], { timeoutMs: input.timeoutMs });
  }
  return run('cyclonedx-npm', ['--output-file', 'sbom-npm.cdx.json'], { timeoutMs: input.timeoutMs });
}

async function runtimeManager() {
  const checks = [
    ['node', ['--version']], ['npm', ['--version']], ['python', ['--version']], ['pip', ['--version']],
    ['javac', ['-version']], ['gcc', ['--version']], ['g++', ['--version']], ['git', ['--version']],
    ['tsc', ['--version']], ['prettier', ['--version']], ['eslint', ['--version']], ['ruff', ['--version']],
    ['pytest', ['--version']], ['chromium', ['--version']]
  ];
  const results = {};
  for (const [command, args] of checks) {
    const result = await run(command, args, { timeoutMs: 3000 });
    results[command] = { available: result.exitCode === 0, version: (result.stdout || result.stderr).trim().split('\n')[0].slice(0, 160) };
  }
  return { runtimes: results };
}

async function execute(input) {
  const action = String(input.action || 'run');
  switch (input.tool) {
    case 'terminal_executor': return terminal(input);
    case 'container_runtime': return terminal(input);
    case 'sandbox_runtime':
      if (action !== 'run') throw new Error('sandbox_runtime action must be run.');
      return String(input.language || 'javascript') === 'python' ? pythonRuntime(input) : javascriptRuntime(input);
    case 'python_runtime': return pythonRuntime(input);
    case 'javascript_runtime': return javascriptRuntime(input);
    case 'browser_runtime': return browserRuntime(input);
    case 'compiler_engine': return compiler(input);
    case 'transpiler': return transpile(input);
    case 'package_manager': return packageManager(input);
    case 'dependency_resolver': return dependencies(input);
    case 'code_formatter': return formatter(input);
    case 'code_linter': return linter(input);
    case 'type_checker': return typeChecker(input);
    case 'static_code_analyzer': return staticAnalyzer(input);
    case 'unit_test_runner': return tests(input, 'unit');
    case 'integration_test_runner': return tests(input, 'integration');
    case 'end_to_end_test_runner': return tests(input, 'e2e');
    case 'debugger': return debuggerTool(input);
    case 'git_engine': return gitTool(input);
    case 'code_diff_engine': return diffTool(input);
    case 'build_engine': return build(input);
    case 'api_testing_engine': return apiTest(input);
    case 'database_testing_client': return databaseTest(input);
    case 'code_coverage_analyzer': return coverage(input);
    case 'performance_profiler': return profiler(input);
    case 'dependency_vulnerability_scanner': return vulnerabilityScan(input);
    case 'secret_scanner': return secretScan(input);
    case 'software_license_scanner': return licenseScan(input);
    case 'sbom_generator': return sbom(input);
    case 'multi_language_runtime_manager': return runtimeManager();
    default: throw new Error(`No runner implementation exists for ${input.tool}.`);
  }
}

async function main() {
  const jobFile = path.join(ROOT, '.arix-job.json');
  const job = JSON.parse(await fs.readFile(jobFile, 'utf8'));
  await writeWorkspace(job.files || {});
  const result = await execute({ ...(job.input || {}), tool: job.tool });
  const updatedFiles = await listWorkspaceFiles();
  const response = { success: true, result, updatedFiles };
  process.stdout.write(JSON.stringify(response));
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ success: false, error: { message: String(error.message || 'Execution failed.'), code: error.code || 'EXECUTION_FAILED' } }));
  process.exitCode = 1;
});

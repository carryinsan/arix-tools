import vm from 'node:vm';
import { format } from 'node:util';
import { readWorkspace } from './files.js';
import { positiveInt, safeProjectId, safeWorkspacePath } from './validation.js';

function resolveCode(files, input, defaultName) {
  const file = safeWorkspacePath(String(input.path || input.filename || defaultName));
  if (typeof input.code === 'string') return { file, code: input.code };
  if (file in files) return { file, code: files[file] };
  const error = new Error(`Provide code or an existing workspace file at ${file}.`);
  error.status = 400;
  error.code = 'MISSING_CODE';
  throw error;
}

function runJsInVm(code, file, timeoutMs) {
  const stdoutLines = [];
  const stderrLines = [];
  const pushLine = (target, args) => {
    const line = format(...args);
    if (target.join('\n').length < 60000) target.push(line);
  };
  const sandbox = {
    console: {
      log: (...args) => pushLine(stdoutLines, args),
      info: (...args) => pushLine(stdoutLines, args),
      debug: (...args) => pushLine(stdoutLines, args),
      warn: (...args) => pushLine(stderrLines, args),
      error: (...args) => pushLine(stderrLines, args)
    },
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    parseInt,
    parseFloat,
    isNaN,
    isFinite
  };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const timeout = positiveInt(timeoutMs, 5000, { min: 100, max: 10000 });
  try {
    const script = new vm.Script(code, { filename: file });
    const value = script.runInContext(context, { timeout });
    const result = {
      file,
      exitCode: 0,
      stdout: stdoutLines.join('\n').slice(0, 60000),
      stderr: stderrLines.join('\n').slice(0, 60000),
      mode: 'serverless-sandbox'
    };
    if (value !== undefined) {
      try {
        result.returnValue = JSON.parse(JSON.stringify(value));
      } catch {
        result.returnValue = String(value).slice(0, 2000);
      }
    }
    return result;
  } catch (error) {
    const timedOut = error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
    const message = error?.stack || error?.message || String(error);
    const combinedErr = [...stderrLines, message].filter(Boolean).join('\n').slice(0, 60000);
    return {
      file,
      exitCode: timedOut ? 124 : 1,
      stdout: stdoutLines.join('\n').slice(0, 60000),
      stderr: combinedErr,
      timedOut,
      mode: 'serverless-sandbox'
    };
  }
}

function unifiedDiff(beforeText, afterText, beforeLabel = 'before', afterLabel = 'after') {
  const a = String(beforeText || '').split('\n');
  const b = String(afterText || '').split('\n');
  if (a.length === b.length && a.every((line, i) => line === b[i])) {
    return { exitCode: 0, stdout: '', stderr: '', changed: false, mode: 'serverless-fallback' };
  }
  const lines = [`--- ${beforeLabel}`, `+++ ${afterLabel}`, `@@ -1,${a.length} +1,${b.length} @@`];
  for (const line of a) lines.push(`-${line}`);
  for (const line of b) lines.push(`+${line}`);
  return { exitCode: 1, stdout: `${lines.join('\n')}\n`, stderr: '', changed: true, mode: 'serverless-fallback' };
}

export function canRunInServerlessFallback(toolName, input = {}) {
  if (toolName === 'javascript_runtime') return true;
  if (toolName === 'sandbox_runtime') return String(input.language || 'javascript').toLowerCase() === 'javascript';
  if (toolName === 'code_diff_engine') return true;
  if (toolName === 'multi_language_runtime_manager') return true;
  if (toolName === 'compiler_engine') {
    return String(input.language || 'javascript').toLowerCase() === 'javascript'
      && String(input.action || 'check').toLowerCase() === 'check';
  }
  return false;
}

export async function runInServerlessFallback(redis, keyId, toolName, input = {}) {
  const projectId = safeProjectId(input.projectId || 'default');
  if (toolName === 'javascript_runtime' || toolName === 'sandbox_runtime') {
    if (toolName === 'sandbox_runtime' && String(input.action || 'run') !== 'run') {
      const error = new Error('sandbox_runtime action must be run.');
      error.status = 400;
      error.code = 'INVALID_ACTION';
      throw error;
    }
    const files = await readWorkspace(redis, keyId, projectId);
    const { file, code } = resolveCode(files, input, 'main.js');
    return runJsInVm(code, file, input.timeoutMs);
  }
  if (toolName === 'compiler_engine') {
    const files = await readWorkspace(redis, keyId, projectId);
    const { file, code } = resolveCode(files, input, 'main.js');
    try {
      new vm.Script(code, { filename: file });
      return { language: 'javascript', action: 'check', file, outputDir: null, exitCode: 0, stdout: '', stderr: '', mode: 'serverless-fallback' };
    } catch (error) {
      return { language: 'javascript', action: 'check', file, outputDir: null, exitCode: 1, stdout: '', stderr: String(error.message || error), mode: 'serverless-fallback' };
    }
  }
  if (toolName === 'code_diff_engine') {
    return unifiedDiff(input.before, input.after, input.beforeLabel || 'before', input.afterLabel || 'after');
  }
  if (toolName === 'multi_language_runtime_manager') {
    return {
      runtimes: {
        node: { available: true, version: process.version }
      },
      runnerOnline: false,
      mode: 'serverless-fallback'
    };
  }
  const error = new Error(`The ${toolName} operation is not supported by the serverless fallback. Start the Docker worker with npm run runner:up.`);
  error.status = 503;
  error.code = 'RUNNER_REQUIRED';
  error.setupCommand = 'npm run runner:up';
  throw error;
}

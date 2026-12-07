import test from 'node:test';
import assert from 'node:assert/strict';
import { safeProjectId, safeWorkspacePath, randomId, positiveInt, safeHexId } from '../lib/validation.js';
import { codeSigningIntegrity } from '../lib/crypto-tools.js';
import { TOOLS, publicToolList } from '../lib/registry.js';
import { hashApiKey, createDeveloperKey } from '../lib/auth.js';
import { RedisClient, DEFAULT_UPSTASH_REDIS_REST_URL, DEFAULT_UPSTASH_REDIS_REST_TOKEN } from '../lib/redis.js';
import { readJson, errorPayload } from '../lib/http.js';
import { fileSystemTool } from '../lib/files.js';
import { readJob, enqueueToolJob, readRunnerHeartbeat, runnerOfflineError, RUNNER_SETUP_COMMAND } from '../lib/queue.js';
import { canRunInServerlessFallback, runInServerlessFallback } from '../lib/serverless-fallback.js';

function createMemoryRedis() {
  const kv = new Map();
  const hashes = new Map();
  const sets = new Map();
  const lists = new Map();
  return {
    configured: true,
    async command(cmd, key, ...args) {
      if (cmd === 'GET') return kv.has(key) ? kv.get(key) : null;
      if (cmd === 'SET') { kv.set(key, args[0]); return 'OK'; }
      if (cmd === 'HGETALL') {
        const h = hashes.get(key);
        if (!h) return [];
        const out = [];
        for (const [k, v] of h.entries()) out.push(k, v);
        return out;
      }
      if (cmd === 'HSET') {
        if (!hashes.has(key)) hashes.set(key, new Map());
        const h = hashes.get(key);
        for (let i = 0; i < args.length; i += 2) h.set(args[i], args[i + 1]);
        return args.length / 2;
      }
      if (cmd === 'HDEL') {
        const h = hashes.get(key);
        if (!h) return 0;
        let removed = 0;
        for (const field of args) if (h.delete(field)) removed++;
        return removed;
      }
      if (cmd === 'SADD') {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(args[0]);
        return 1;
      }
      if (cmd === 'LPUSH') {
        if (!lists.has(key)) lists.set(key, []);
        lists.get(key).unshift(args[0]);
        return lists.get(key).length;
      }
      if (cmd === 'LLEN') return (lists.get(key) || []).length;
      return null;
    },
    async getJson(key) {
      const val = await this.command('GET', key);
      return val ? JSON.parse(val) : null;
    },
    async setJson(key, value) {
      return this.command('SET', key, JSON.stringify(value));
    }
  };
}

test('all 33 requested coding tools are registered with unique names', () => {
  assert.equal(TOOLS.length, 33);
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, 33);
  assert.equal(publicToolList().length, 33);
  assert.equal(TOOLS.filter((tool) => tool.requiresRunner).length, 31);
  assert.ok(TOOLS.every((tool) => tool.inputSchema?.type === 'object' && tool.inputSchema.required?.includes('action')));
  assert.deepEqual(TOOLS.find((tool) => tool.name === 'compiler_engine').inputSchema.properties.action.enum, ['check', 'compile']);
  assert.deepEqual(TOOLS.find((tool) => tool.name === 'dependency_resolver').inputSchema.properties.action.enum, ['check', 'resolve']);
});

test('RedisClient uses hardcoded Upstash credentials by default and respects overrides', () => {
  const defaultClient = new RedisClient({});
  assert.equal(defaultClient.configured, true);
  assert.equal(defaultClient.url, DEFAULT_UPSTASH_REDIS_REST_URL);
  assert.equal(defaultClient.token, DEFAULT_UPSTASH_REDIS_REST_TOKEN);
  assert.equal(defaultClient.url, 'https://immortal-eagle-36171.upstash.io');
  assert.equal(defaultClient.token, 'AY1LAAIgcDE5MjFiMmNkNGQ4M2M0ODQ2YWNhYjU0YmFmMzlhNjliNw');

  const overrideClient = new RedisClient({
    UPSTASH_REDIS_REST_URL: 'https://custom.upstash.io/',
    UPSTASH_REDIS_REST_TOKEN: 'custom-token'
  });
  assert.equal(overrideClient.url, 'https://custom.upstash.io');
  assert.equal(overrideClient.token, 'custom-token');
});

test('project ids, workspace paths, positiveInt and safeHexId validate safely', () => {
  assert.equal(safeProjectId('my-project_2'), 'my-project_2');
  assert.throws(() => safeProjectId('../escape'));
  assert.equal(safeWorkspacePath('src/main.js'), 'src/main.js');
  assert.throws(() => safeWorkspacePath('../secrets.env'));
  assert.throws(() => safeWorkspacePath('/etc/passwd'));
  assert.throws(() => safeWorkspacePath('src//main.js'));
  assert.equal(positiveInt('not-a-number', 42), 42);
  assert.equal(positiveInt('-5', 42), 42);
  assert.equal(positiveInt('100', 42), 100);
  assert.equal(safeHexId('deadbeef01234567'), true);
  assert.equal(safeHexId('../bad'), false);
});

test('random ids and API key hashes have expected forms', () => {
  assert.match(randomId(12), /^[a-f0-9]{24}$/);
  assert.match(hashApiKey('arix_live_sample'), /^[a-f0-9]{64}$/);
});

test('HMAC code signing verifies original content and rejects tampering or non-hex signatures', () => {
  const env = { ARIX_SIGNING_SECRET: 'x'.repeat(48) };
  const files = { 'src/a.js': 'const a = 1;', 'README.md': 'hello' };
  const signed = codeSigningIntegrity({ action: 'sign', files }, env);
  assert.equal(signed.algorithm, 'HMAC-SHA256');
  assert.equal(codeSigningIntegrity({ action: 'verify', files, signature: signed.signature }, env).valid, true);
  assert.equal(codeSigningIntegrity({ action: 'verify', files, signature: 'not-valid-hex' }, env).valid, false);
  const changed = { ...files, 'src/a.js': 'const a = 2;' };
  assert.equal(codeSigningIntegrity({ action: 'verify', files: changed, signature: signed.signature }, env).valid, false);
});

test('HMAC tool fails closed without a configured secret', () => {
  assert.throws(() => codeSigningIntegrity({ content: 'hello' }, {}), /ARIX_SIGNING_SECRET/);
});

test('readJson handles Buffer, string, object, and enforces size limits', async () => {
  assert.deepEqual(await readJson({ body: Buffer.from('{"a":1}') }), { a: 1 });
  assert.deepEqual(await readJson({ body: '{"b":2}' }), { b: 2 });
  assert.deepEqual(await readJson({ body: { c: 3 } }), { c: 3 });
  await assert.rejects(() => readJson({ body: 'x'.repeat(100) }, 10), { code: 'BODY_TOO_LARGE' });
  await assert.rejects(() => readJson({ body: '{bad json' }), { code: 'INVALID_JSON' });
});

test('fileSystemTool move to same path preserves file without deleting it', async () => {
  const redis = createMemoryRedis();
  await fileSystemTool(redis, 'key1', { action: 'write', projectId: 'p1', path: 'a.txt', content: 'hello' });
  await fileSystemTool(redis, 'key1', { action: 'move', projectId: 'p1', from: 'a.txt', to: 'a.txt', overwrite: true });
  const read = await fileSystemTool(redis, 'key1', { action: 'read', projectId: 'p1', path: 'a.txt' });
  assert.equal(read.content, 'hello');
});

test('enqueueToolJob validates inline code paths and readJob rejects invalid IDs', async () => {
  const redis = createMemoryRedis();
  await redis.setJson('arix:runner:heartbeat', { runnerId: 'r1', at: Date.now(), image: 'test' });
  const auth = { record: { id: 'key1', networkAllowed: false } };
  await assert.rejects(
    () => enqueueToolJob(redis, auth, 'javascript_runtime', { action: 'run', path: '../escape.js', code: '1+1' }),
    { code: 'INVALID_PATH' }
  );
  const queued = await enqueueToolJob(redis, auth, 'transpiler', { action: 'transpile', path: 'src/app.ts', code: 'const x: number = 1;' });
  assert.equal(queued.status, 'queued');
  await assert.rejects(() => readJob(redis, 'not-a-valid-job-id', 'key1'), { code: 'JOB_NOT_FOUND' });
});

test('createDeveloperKey issues keys directly and normalizes allowedOrigins', async () => {
  const redis = createMemoryRedis();
  const created = await createDeveloperKey(redis, { label: 'Test', allowedOrigins: ['*', 'https://app.example.com/path', 'invalid'] });
  assert.match(created.apiKey, /^arix_live_/);
  assert.deepEqual(created.key.allowedOrigins, ['*', 'https://app.example.com']);
});

test('serverless fallback runs JS sandbox_runtime safely when Docker runner is offline', async () => {
  const redis = createMemoryRedis();
  assert.equal(canRunInServerlessFallback('sandbox_runtime', { language: 'javascript' }), true);
  assert.equal(canRunInServerlessFallback('sandbox_runtime', { language: 'python' }), false);
  const res = await runInServerlessFallback(redis, 'k1', 'sandbox_runtime', {
    action: 'run',
    language: 'javascript',
    code: 'console.log("Sandbox is running"); typeof process;'
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, 'Sandbox is running');
  assert.equal(res.returnValue, 'undefined');
  assert.equal(res.mode, 'serverless-sandbox');

  const diff = await runInServerlessFallback(redis, 'k1', 'code_diff_engine', {
    action: 'diff',
    before: 'a\n',
    after: 'b\n'
  });
  assert.equal(diff.changed, true);
  assert.equal(diff.exitCode, 1);
});


test('every runner-backed tool fails fast with one consistent setup hint when heartbeat is absent', async () => {
  const calls = [];
  const redis = {
    async getJson() { return null; },
    async command(...args) { calls.push(args); return 0; }
  };
  const auth = { record: { id: 'key1', networkAllowed: false } };
  const runnerTools = TOOLS.filter((tool) => tool.requiresRunner);
  assert.equal(runnerTools.length, 31);

  for (const tool of runnerTools) {
    await assert.rejects(
      () => enqueueToolJob(redis, auth, tool.name, { action: tool.inputSchema.properties.action.enum?.[0] || 'run' }),
      (error) => error.code === 'RUNNER_OFFLINE'
        && error.status === 503
        && error.setupCommand === RUNNER_SETUP_COMMAND
        && error.noJobQueued === true
        && error.charged === false
    );
  }
  assert.deepEqual(calls, [], 'offline requests must not touch queue lists or create jobs');
  assert.deepEqual(await readRunnerHeartbeat(redis), {
    online: false,
    state: 'offline',
    runnerId: null,
    lastSeen: null,
    heartbeatAgeMs: null,
    heartbeatTtlMs: 30000,
    image: null,
    setupCommand: RUNNER_SETUP_COMMAND,
    requiresDockerHost: true
  });
});


test('RUNNER_OFFLINE errors expose setup guidance and guarantee no queue/charge metadata', () => {
  const payload = errorPayload(runnerOfflineError(), 'req-test');
  assert.equal(payload.error.code, 'RUNNER_OFFLINE');
  assert.equal(payload.error.setupCommand, 'npm run runner:up');
  assert.equal(payload.error.noJobQueued, true);
  assert.equal(payload.error.charged, false);
  assert.equal(payload.error.requestId, 'req-test');
  assert.match(payload.error.message, /Vercel Functions cannot start the persistent Docker worker/);
});


test('a completed route preflight cannot fail with a late offline error after quota consumption', async () => {
  const redis = createMemoryRedis();
  const auth = { record: { id: 'key1', networkAllowed: false } };
  const queued = await enqueueToolJob(
    redis,
    auth,
    'terminal_executor',
    { action: 'run', command: 'pwd' },
    {},
    { preflightComplete: true }
  );
  assert.equal(queued.status, 'queued');
  assert.ok(queued.jobId);
});

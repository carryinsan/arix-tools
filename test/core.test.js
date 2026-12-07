import test from 'node:test';
import assert from 'node:assert/strict';
import { safeProjectId, safeWorkspacePath, randomId, positiveInt, safeHexId } from '../lib/validation.js';
import { codeSigningIntegrity } from '../lib/crypto-tools.js';
import { TOOLS, publicToolList } from '../lib/registry.js';
import { hashApiKey, authenticateAdmin, createDeveloperKey } from '../lib/auth.js';
import { RedisClient, DEFAULT_UPSTASH_REDIS_REST_URL, DEFAULT_UPSTASH_REDIS_REST_TOKEN } from '../lib/redis.js';
import { readJson } from '../lib/http.js';
import { fileSystemTool } from '../lib/files.js';
import { readJob, enqueueToolJob } from '../lib/queue.js';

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

test('authenticateAdmin and createDeveloperKey handle headers and wildcard origins safely', async () => {
  assert.throws(() => authenticateAdmin({ headers: {} }, { ARIX_ADMIN_TOKEN: '' }), { code: 'ADMIN_UNAUTHORIZED' });
  assert.doesNotThrow(() => authenticateAdmin({ headers: { Authorization: 'Bearer secret123' } }, { ARIX_ADMIN_TOKEN: 'secret123' }));
  const redis = createMemoryRedis();
  const created = await createDeveloperKey(redis, { label: 'Test', allowedOrigins: ['*', 'https://app.example.com/path', 'invalid'] });
  assert.deepEqual(created.key.allowedOrigins, ['*', 'https://app.example.com']);
});

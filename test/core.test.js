import test from 'node:test';
import assert from 'node:assert/strict';
import { safeProjectId, safeWorkspacePath, randomId } from '../lib/validation.js';
import { codeSigningIntegrity } from '../lib/crypto-tools.js';
import { TOOLS, publicToolList } from '../lib/registry.js';
import { hashApiKey } from '../lib/auth.js';

test('all 33 requested coding tools are registered with unique names', () => {
  assert.equal(TOOLS.length, 33);
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, 33);
  assert.equal(publicToolList().length, 33);
  assert.equal(TOOLS.filter((tool) => tool.requiresRunner).length, 31);
  assert.ok(TOOLS.every((tool) => tool.inputSchema?.type === 'object' && tool.inputSchema.required?.includes('action')));
  assert.deepEqual(TOOLS.find((tool) => tool.name === 'compiler_engine').inputSchema.properties.action.enum, ['check', 'compile']);
  assert.deepEqual(TOOLS.find((tool) => tool.name === 'dependency_resolver').inputSchema.properties.action.enum, ['check', 'resolve']);
});

test('project ids and workspace paths reject traversal and absolute paths', () => {
  assert.equal(safeProjectId('my-project_2'), 'my-project_2');
  assert.throws(() => safeProjectId('../escape'));
  assert.equal(safeWorkspacePath('src/main.js'), 'src/main.js');
  assert.throws(() => safeWorkspacePath('../secrets.env'));
  assert.throws(() => safeWorkspacePath('/etc/passwd'));
  assert.throws(() => safeWorkspacePath('src//main.js'));
});

test('random ids and API key hashes have expected forms', () => {
  assert.match(randomId(12), /^[a-f0-9]{24}$/);
  assert.match(hashApiKey('arix_live_sample'), /^[a-f0-9]{64}$/);
});

test('HMAC code signing verifies original content and rejects tampering', () => {
  const env = { ARIX_SIGNING_SECRET: 'x'.repeat(48) };
  const files = { 'src/a.js': 'const a = 1;', 'README.md': 'hello' };
  const signed = codeSigningIntegrity({ action: 'sign', files }, env);
  assert.equal(signed.algorithm, 'HMAC-SHA256');
  assert.equal(codeSigningIntegrity({ action: 'verify', files, signature: signed.signature }, env).valid, true);
  const changed = { ...files, 'src/a.js': 'const a = 2;' };
  assert.equal(codeSigningIntegrity({ action: 'verify', files: changed, signature: signed.signature }, env).valid, false);
});

test('HMAC tool fails closed without a configured secret', () => {
  assert.throws(() => codeSigningIntegrity({ content: 'hello' }, {}), /ARIX_SIGNING_SECRET/);
});

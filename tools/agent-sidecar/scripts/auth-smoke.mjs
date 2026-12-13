#!/usr/bin/env node
// Exercise the real provider transport against a local rejection endpoint.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManagerRegistry } from '../dist/session.js';

const tmp = mkdtempSync(join(tmpdir(), 'wwp-auth-test-'));
const names = ['CODEX_HOME', 'OPENAI_API_KEY', 'PI_CODING_AGENT_DIR', 'WWP_CODEX_BASE_URL', 'WWP_CODEX_MODEL'];
const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
const requests = [];
const server = createServer((req, res) => {
  requests.push(req.headers.authorization);
  req.resume();
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'INVALID_API_KEY', message: 'Deliberate test rejection' } }));
});
let registry;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.CODEX_HOME = tmp;
  process.env.PI_CODING_AGENT_DIR = join(tmp, 'pi');
  process.env.OPENAI_API_KEY = 'test-stale-environment';
  delete process.env.WWP_CODEX_BASE_URL;
  delete process.env.WWP_CODEX_MODEL;
  writeFileSync(join(tmp, 'config.toml'), `model = "test-model"\nmodel_provider = "test"\n[model_providers.test]\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\n`);
  const setFileKey = key => writeFileSync(join(tmp, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
  setFileKey('test-file-first');
  registry = new SessionManagerRegistry({ studioBaseUrl: 'http://127.0.0.1:9', cwd: tmp });
  assert.deepEqual(await registry.health(), { ok: true, model: 'wwp-codex/test-model' });
  assert.equal(requests.length, 0, 'health only checks configuration');
  async function rejectedTurn(id, expectedKey) {
    const events = [];
    const result = await registry.prompt(id, 'hello', {}, event => events.push(event));
    assert.equal(requests.at(-1), `Bearer ${expectedKey}`);
    assert.equal(result.error?.code, 'TURN_FAILED');
    assert.match(result.error.message, /Deliberate test rejection/);
    assert.ok(events.some(event => event.type === 'turn.failed'));
  }
  await rejectedTurn('file', 'test-file-first');
  setFileKey('test-file-rotated');
  await rejectedTurn('rotated', 'test-file-rotated');
  setFileKey('');
  await rejectedTurn('fallback', 'test-stale-environment');
  delete process.env.OPENAI_API_KEY;
  assert.equal((await registry.health()).ok, false);
  console.log('AUTH SMOKE OK: file priority, CODEX_HOME, runtime rotation, environment fallback, missing auth, 401 propagation');
} finally {
  registry?.disposeAll();
  await new Promise(resolve => server.close(resolve));
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(tmp, { recursive: true, force: true });
}

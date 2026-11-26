import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function start(dir) {
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: dir, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  });
  const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`Server exited (${code})`); })]);
  const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
  assert.ok(port);
  return { child, url: `http://127.0.0.1:${port}` };
}
async function stop(server) { server.child.kill(); await once(server.child, 'exit'); }
const headers = { Authorization: 'Bearer first', 'Content-Type': 'application/json' };

test('shared settings persist across restart without revealing server keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-settings-'));
  await writeFile(join(dir, 'keys'), 'first\nsecond\n');
  let server = await start(dir);
  try {
    const saved = await fetch(`${server.url}/api/model-settings`, { method: 'PUT', headers, body: JSON.stringify({ whisper: { url: 'http://whisper:8080', key: 'whisper-secret' }, llama: { url: 'http://llama:8080', key: 'llama-secret' } }) });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(await saved.text(), /whisper-secret|llama-secret/);
    await stop(server);
    server = await start(dir);
    const response = await fetch(`${server.url}/api/model-settings`, { headers: { Authorization: 'Bearer second' } });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(text, /whisper-secret|llama-secret/);
    assert.deepEqual(JSON.parse(text), { whisper: { url: 'http://whisper:8080', hasKey: true }, llama: { url: 'http://llama:8080', hasKey: true } });
    assert.equal((await fetch(`${server.url}/api/model-settings`)).status, 401);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('availability checks use authenticated model health endpoints and tolerate failure', async () => {
  const { createServer } = await import('node:http');
  const model = createServer((req, res) => {
    if (req.url === '/health' && req.headers.authorization === 'Bearer model-secret') res.writeHead(200).end('ok');
    else res.writeHead(401).end();
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const modelUrl = `http://127.0.0.1:${model.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'model-health-'));
  await writeFile(join(dir, 'keys'), 'first\n');
  const server = await start(dir);
  try {
    await fetch(`${server.url}/api/model-settings`, { method: 'PUT', headers, body: JSON.stringify({ whisper: { url: modelUrl, key: 'model-secret' }, llama: { url: modelUrl, key: 'wrong' } }) });
    const response = await fetch(`${server.url}/api/model-settings/status`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { whisper: 'available', llama: 'unavailable' });
    await new Promise(resolve => model.close(resolve));
    const offline = await fetch(`${server.url}/api/model-settings/status`, { headers });
    assert.deepEqual(await offline.json(), { whisper: 'unavailable', llama: 'unavailable' });
    assert.equal((await fetch(`${server.url}/api/videos`, { headers })).status, 200);
  } finally { if (model.listening) await new Promise(resolve => model.close(resolve)); await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('omitted keys remain usable, keys can be removed, and invalid URLs are rejected', async () => {
  const { createServer } = await import('node:http');
  const model = createServer((req, res) => res.writeHead(req.headers.authorization === 'Bearer secret' ? 200 : 401).end());
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'model-keys-'));
  await writeFile(join(dir, 'keys'), 'first\n');
  const server = await start(dir);
  const put = body => fetch(`${server.url}/api/model-settings`, { method: 'PUT', headers, body: JSON.stringify(body) });
  const url = `http://127.0.0.1:${model.address().port}`;
  try {
    assert.equal((await put({ whisper: { url, key: 'secret' }, llama: { url: '', key: '' } })).status, 200);
    assert.equal((await put({ whisper: { url }, llama: { url: '' } })).status, 200);
    assert.equal((await (await fetch(`${server.url}/api/model-settings/status`, { headers })).json()).whisper, 'available');
    assert.equal((await put({ whisper: { url: 'http://user:secret@example.com' }, llama: { url: '' } })).status, 400);
    assert.equal((await put({ whisper: { url, key: '' }, llama: { url: '' } })).status, 200);
    assert.equal((await (await fetch(`${server.url}/api/model-settings/status`, { headers })).json()).whisper, 'unavailable');
  } finally { await new Promise(resolve => model.close(resolve)); await stop(server); await rm(dir, { recursive: true, force: true }); }
});

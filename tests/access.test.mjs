import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function start(keysFile) {
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, KEYS_FILE: keysFile, DATA_DIR: join(keysFile, '..', 'data'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  });
  const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`Server exited before listening (${code})`); })]);
  const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
  assert.ok(port, 'server reports its port');
  return { child, url: `http://127.0.0.1:${port}` };
}

test('valid keys access the same empty library; missing and invalid keys are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'access-'));
  await writeFile(join(dir, 'keys'), 'first-key\nsecond-key\n');
  const { child, url } = await start(join(dir, 'keys'));
  try {
    for (const key of [undefined, 'wrong-key']) {
      const response = await fetch(`${url}/api/videos`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
      assert.equal(response.status, 401);
    }
    for (const key of ['first-key', 'second-key']) {
      const response = await fetch(`${url}/api/videos`, { headers: { Authorization: `Bearer ${key}` } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), []);
    }
  } finally { child.kill(); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

test('key file changes take effect only after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'access-'));
  const file = join(dir, 'keys');
  await writeFile(file, 'old-key\n');
  let server = await start(file);
  const status = (key) => fetch(`${server.url}/api/videos`, { headers: { Authorization: `Bearer ${key}` } }).then(r => r.status);
  try {
    await writeFile(file, 'new-key\n');
    assert.equal(await status('old-key'), 200);
    assert.equal(await status('new-key'), 401);
    server.child.kill(); await once(server.child, 'exit');
    server = await start(file);
    assert.equal(await status('old-key'), 401);
    assert.equal(await status('new-key'), 200);
  } finally { server.child.kill(); await once(server.child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

test('download tickets are scoped, single use and never contain the access key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-')); await writeFile(join(dir, 'keys'), 'secret-key\n');
  const { child, url } = await start(join(dir, 'keys'));
  try {
    const path = '/api/videos/1234/source';
    const ticket = await fetch(url + '/api/download-ticket', { method: 'POST', headers: { Authorization: 'Bearer secret-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) });
    assert.equal(ticket.status, 200); assert.equal(ticket.headers.get('cache-control'), 'no-store');
    const { downloadUrl } = await ticket.json(); assert.ok(!downloadUrl.includes('secret-key'));
    assert.equal((await fetch(url + downloadUrl.replace('/source?', '/video.mkv?'))).status, 401);
    assert.equal((await fetch(url + downloadUrl)).status, 404);
    assert.equal((await fetch(url + downloadUrl)).status, 401);
    assert.equal((await fetch(url + '/api/videos')).status, 401);
  } finally { child.kill(); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

test('download stream open failure does not crash the shared server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stream-race-')); await writeFile(join(dir, 'keys'), 'key\n');
  const { mkdir } = await import('node:fs/promises'); const { DatabaseSync } = await import('node:sqlite');
  const data = join(dir, 'data'); await mkdir(join(data, 'sources'), { recursive: true });
  const db = new DatabaseSync(join(data, 'library.sqlite')); db.exec("CREATE TABLE videos (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO videos VALUES ('1234', 'test')"); db.close();
  await writeFile(join(data, 'sources', '1234'), 'video');
  const hook = join(dir, 'hook.cjs');
  await writeFile(hook, `const fs = require('node:fs'); const { syncBuiltinESMExports } = require('node:module'); const original = fs.createReadStream; fs.createReadStream = function(path, ...args) { if (String(path).endsWith('1234')) { const { Readable } = require('node:stream'); return new Readable({ read() { this.destroy(Object.assign(new Error('gone'), {code:'ENOENT'})); } }); } return original.call(this, path, ...args); }; syncBuiltinESMExports();`);
  const child = spawn(process.execPath, ['--require', hook, 'dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: data, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
  try {
    const response = await fetch(url + '/api/videos/1234/source', { headers: { Authorization: 'Bearer key' } }).catch(() => null);
    if (response) await response.arrayBuffer().catch(() => {});
    assert.equal((await fetch(url + '/api/videos', { headers: { Authorization: 'Bearer key' } })).status, 200);
  } finally { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } await rm(dir, { recursive: true, force: true }); }
});

test('expired download tickets are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-expiry-')); await writeFile(join(dir, 'keys'), 'key\n');
  const flag = join(dir, 'expired'); const hook = join(dir, 'clock.cjs');
  await writeFile(hook, `const fs = require('node:fs'); const now = Date.now; Date.now = () => now() + (fs.existsSync(${JSON.stringify(flag)}) ? 61000 : 0);`);
  const child = spawn(process.execPath, ['--require', hook, 'dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
  try {
    const response = await fetch(url + '/api/download-ticket', { method: 'POST', headers: { Authorization: 'Bearer key', 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/api/videos/1234/source' }) });
    const { downloadUrl } = await response.json(); await writeFile(flag, '');
    assert.equal((await fetch(url + downloadUrl)).status, 401);
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); } await rm(dir, { recursive: true, force: true }); }
});

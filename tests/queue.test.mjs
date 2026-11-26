import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const auth = { Authorization: 'Bearer key' };
async function start(dir, processor) {
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: process.execPath, QUEUE_TEST_PROCESSOR_URL: processor }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`Server exited (${code})`); })]);
  return { child, url: `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}` };
}
async function stop(server) { server.child.kill(); await once(server.child, 'exit'); }
async function request(url, path, method = 'GET', body, key = 'key') {
  return fetch(url + path, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function waitFor(fn) { for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await new Promise(r => setTimeout(r, 30)); } throw new Error('timed out'); }

test('shared queue runs one job at a time and respects reordered and cancelled waiting jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-')); await writeFile(join(dir, 'keys'), 'key\nother\n');
  const pending = []; const processor = createServer((req, res) => { pending.push(res); req.resume(); });
  processor.listen(0, '127.0.0.1'); await once(processor, 'listening');
  const server = await start(dir, `http://127.0.0.1:${processor.address().port}`);
  try {
    const videos = [];
    for (const name of ['one', 'two', 'three', 'four']) {
      const r = await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': name }, body: 'fixture' }); assert.equal(r.status, 201); videos.push(await r.json());
    }
    const jobs = [];
    for (const video of videos) { const r = await request(server.url, '/api/queue', 'POST', { videoId: video.id }); assert.equal(r.status, 201); jobs.push(await r.json()); }
    await waitFor(() => pending.length === 1);
    assert.equal((await request(server.url, `/api/queue/${jobs[3].id}/move`, 'POST', { beforeId: jobs[1].id })).status, 200);
    assert.equal((await request(server.url, `/api/queue/${jobs[2].id}`, 'DELETE')).status, 200);
    let queue = await (await request(server.url, '/api/queue', 'GET', undefined, 'other')).json();
    assert.deepEqual(queue.filter(j => j.status === 'waiting').map(j => j.id), [jobs[3].id, jobs[1].id]);
    assert.equal(queue.find(j => j.id === jobs[0].id).stage, 'processing');
    assert.equal(pending.length, 1);
    pending[0].end('ok'); await waitFor(() => pending.length === 2); pending[1].end('ok'); await waitFor(() => pending.length === 3); pending[2].end('ok');
    queue = await waitFor(async () => { const q = await (await request(server.url, '/api/queue')).json(); return q.filter(j => j.status === 'completed').length === 3 && q; });
    assert.equal(queue.find(j => j.id === jobs[2].id).status, 'cancelled');
  } finally { for (const res of pending) res.end(); await stop(server); processor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('restart marks the running job interrupted and resumes persisted waiting jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-')); await writeFile(join(dir, 'keys'), 'key\n');
  const pending = []; const processor = createServer((req, res) => { pending.push(res); req.resume(); });
  processor.listen(0, '127.0.0.1'); await once(processor, 'listening'); const endpoint = `http://127.0.0.1:${processor.address().port}`;
  let server = await start(dir, endpoint);
  try {
    const jobs = [];
    for (const name of ['one', 'two']) {
      const video = await (await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': name }, body: 'fixture' })).json();
      jobs.push(await (await request(server.url, '/api/queue', 'POST', { videoId: video.id })).json());
    }
    await waitFor(() => pending.length === 1); await stop(server); server = await start(dir, endpoint);
    await waitFor(() => pending.length === 2);
    const queue = await (await request(server.url, '/api/queue')).json();
    assert.equal(queue.find(j => j.id === jobs[0].id).status, 'interrupted');
    assert.equal(queue.find(j => j.id === jobs[1].id).status, 'running');
    assert.equal((await request(server.url, '/api/queue', 'GET', undefined, 'bad')).status, 401);
    pending[1].end('ok');
    await waitFor(async () => (await (await request(server.url, '/api/queue')).json()).find(j => j.id === jobs[1].id).status === 'completed');
    const retry = await request(server.url, '/api/queue', 'POST', { videoId: queue.find(j => j.id === jobs[0].id).videoId, confirmReplace: true });
    assert.equal(retry.status, 201);
    await waitFor(() => pending.length === 3); pending[2].end('ok');
    const retried = await retry.json();
    await waitFor(async () => (await (await request(server.url, '/api/queue')).json()).find(j => j.id === retried.id).status === 'completed');
  } finally { for (const res of pending) res.end(); await stop(server); processor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('unconfigured processor reports failure rather than fabricated results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-')); await writeFile(join(dir, 'keys'), 'key\n'); const server = await start(dir, '');
  try {
    assert.equal((await request(server.url, '/api/queue', 'POST', { videoId: 'missing' })).status, 404);
    const video = await (await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': 'one' }, body: 'fixture' })).json();
    const job = await (await request(server.url, '/api/queue', 'POST', { videoId: video.id })).json();
    const failed = await waitFor(async () => (await (await request(server.url, '/api/queue')).json()).find(j => j.id === job.id && j.status === 'failed'));
    assert.match(failed.error, /не подключён/);
    assert.equal((await request(server.url, `/api/queue/${job.id}`, 'DELETE')).status, 409);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('cancelling a running job aborts its processor and starts the next job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'queue-cancel-')); await writeFile(join(dir, 'keys'), 'key\n');
  const pending = []; const processor = createServer((req, res) => { pending.push(res); req.resume(); });
  processor.listen(0, '127.0.0.1'); await once(processor, 'listening');
  const server = await start(dir, `http://127.0.0.1:${processor.address().port}`);
  try {
    const jobs = [];
    for (const name of ['one', 'two']) {
      const video = await (await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': name }, body: 'fixture' })).json();
      jobs.push(await (await request(server.url, '/api/queue', 'POST', { videoId: video.id })).json());
    }
    await waitFor(() => pending.length === 1);
    const closed = once(pending[0], 'close');
    assert.equal((await request(server.url, `/api/queue/${jobs[0].id}`, 'DELETE')).status, 200);
    await closed; await waitFor(() => pending.length === 2);
    const queue = await (await request(server.url, '/api/queue')).json();
    assert.equal(queue.find(j => j.id === jobs[0].id).status, 'cancelled');
    pending[1].end('ok');
    await waitFor(async () => (await (await request(server.url, '/api/queue')).json()).find(j => j.id === jobs[1].id).status === 'completed');
  } finally { for (const res of pending) res.end(); await stop(server); processor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('deleting a running video requires confirmation, aborts processing and removes it for all users', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'video-delete-')); await writeFile(join(dir, 'keys'), 'key\nother\n');
  const pending = []; const processor = createServer((req, res) => { pending.push(res); req.resume(); });
  processor.listen(0, '127.0.0.1'); await once(processor, 'listening');
  const server = await start(dir, `http://127.0.0.1:${processor.address().port}`);
  try {
    const video = await (await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': 'one' }, body: 'fixture' })).json();
    const job = await (await request(server.url, '/api/queue', 'POST', { videoId: video.id })).json();
    await waitFor(() => pending.length === 1);
    assert.equal((await request(server.url, `/api/videos/${video.id}`, 'DELETE')).status, 409);
    assert.equal((await request(server.url, `/api/videos/${video.id}/source`, 'GET', undefined, 'other')).status, 200);
    const closed = once(pending[0], 'close');
    assert.equal((await request(server.url, `/api/videos/${video.id}`, 'DELETE', { confirm: true }, 'other')).status, 200);
    await closed;
    assert.equal((await request(server.url, `/api/videos/${video.id}/source`)).status, 404);
    assert.deepEqual(await (await request(server.url, '/api/videos')).json(), []);
    assert.equal((await (await request(server.url, '/api/queue')).json()).some(item => item.id === job.id), false);
  } finally { for (const res of pending) res.end(); await stop(server); processor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('reprocessing without existing results still requires confirmation by another user', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'video-reprocess-')); await writeFile(join(dir, 'keys'), 'key\nother\n');
  const server = await start(dir, '');
  try {
    const video = await (await fetch(server.url + '/api/videos', { method: 'POST', headers: { ...auth, 'X-File-Name': 'one' }, body: 'fixture' })).json();
    const job = await (await request(server.url, '/api/queue', 'POST', { videoId: video.id })).json();
    await waitFor(async () => (await (await request(server.url, '/api/queue')).json()).find(item => item.id === job.id && item.status === 'failed'));
    assert.equal((await request(server.url, '/api/queue', 'POST', { videoId: video.id }, 'other')).status, 409);
    assert.equal((await request(server.url, '/api/queue', 'POST', { videoId: video.id, confirmReplace: true }, 'other')).status, 201);
    assert.equal((await request(server.url, `/api/videos/${video.id}/source`)).status, 200);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

for (const blockedStatus of ['running|failed', 'failed']) test(`disk-full ${blockedStatus} writes report failure and recover after space is restored`, async () => {
  const { mkdir, unlink } = await import('node:fs/promises'); const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(join(tmpdir(), 'queue-full-')); const data = join(dir, 'data'); await mkdir(data);
  await writeFile(join(dir, 'keys'), 'key\n'); const flag = join(dir, 'full'); await writeFile(flag, '');
  const db = new DatabaseSync(join(data, 'library.sqlite'));
  db.exec("CREATE TABLE videos (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO videos VALUES ('1234', 'one'); CREATE TABLE jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, stage TEXT, error TEXT, position INTEGER NOT NULL, chapters INTEGER NOT NULL DEFAULT 0, create_mkv INTEGER NOT NULL DEFAULT 0); INSERT INTO jobs VALUES ('abcd', '1234', 'waiting', NULL, NULL, 1, 0, 0)"); db.close();
  const hook = join(dir, 'full.cjs'); await writeFile(hook, `const { DatabaseSync } = require('node:sqlite'); const fs = require('node:fs'); const original = DatabaseSync.prototype.prepare; DatabaseSync.prototype.prepare = function(sql) { const statement = original.call(this, sql); if (/UPDATE jobs SET status = '(${blockedStatus})'/.test(sql)) return new Proxy(statement, {get(target, property) { if (property === 'run') return (...args) => { if (fs.existsSync(${JSON.stringify(flag)})) throw new Error('database or disk is full'); return target.run(...args); }; const value = target[property]; return typeof value === 'function' ? value.bind(target) : value; }}); return statement; };`);
  const child = spawn(process.execPath, ['--require', hook, 'dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: data, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
  let restarted;
  try {
    const failed = await waitFor(async () => (await (await request(url, '/api/queue')).json()).find(j => j.status === 'failed'));
    assert.match(failed.error, /Недостаточно места/); await unlink(flag);
    await new Promise(resolve => setTimeout(resolve, 2500));
    child.kill(); await once(child, 'exit'); restarted = await start(dir, '');
    const persisted = await (await request(restarted.url, '/api/queue')).json();
    assert.equal(persisted[0].status, 'failed'); assert.match(persisted[0].error, /Недостаточно места/);
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); } if (restarted) await stop(restarted); await rm(dir, { recursive: true, force: true }); }
});

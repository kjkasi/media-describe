import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

async function start(dir, extra = {}) {
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', ...extra }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`Server exited (${code})`); })]);
  return { child, url: `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}` };
}
const auth = { Authorization: 'Bearer key' };
const upload = (url, data, name = 'video.mp4') => fetch(`${url}/api/videos`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }, body: data });
const list = url => fetch(`${url}/api/videos`, { headers: auth }).then(r => r.json());
async function stop(server) { server.child.kill(); await once(server.child, 'exit'); }

test('rejects uploads exceeding the configured maximum without publishing them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-')); await writeFile(join(dir, 'keys'), 'key\n');
  const server = await start(dir, { MAX_UPLOAD_BYTES: '4' });
  try {
    const response = await upload(server.url, Buffer.from('12345'));
    assert.equal(response.status, 413);
    assert.deepEqual(await list(server.url), []);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
test('valid videos with identical names survive restart and download unchanged', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=0.2', '-c:v', 'mpeg4', '-y', input]).status, 0);
  const bytes = await readFile(input);
  let server = await start(dir);
  try {
    for (let i = 0; i < 2; i++) assert.equal((await upload(server.url, bytes, 'одинаково.mp4')).status, 201);
    await stop(server); server = await start(dir);
    const videos = await list(server.url);
    assert.equal(videos.length, 2);
    assert.notEqual(videos[0].id, videos[1].id);
    for (const video of videos) {
      assert.equal(video.name, 'одинаково.mp4');
      const response = await fetch(`${server.url}/api/videos/${video.id}/source`, { headers: auth });
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('corrupt and audio-only files are rejected without entering the library', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-')); await writeFile(join(dir, 'keys'), 'key\n');
  const audio = join(dir, 'audio.wav');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=0.2', '-y', audio]).status, 0);
  const server = await start(dir);
  try {
    for (const data of [Buffer.from('not a video'), await readFile(audio)]) {
      const response = await upload(server.url, data);
      assert.equal(response.status, 422); assert.match((await response.json()).error, /видеодорожку/);
    }
    assert.deepEqual(await list(server.url), []);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('an interrupted upload is not published and can be retried', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=0.2', '-c:v', 'mpeg4', '-y', input]).status, 0);
  const bytes = await readFile(input); const server = await start(dir);
  try {
    const { request } = await import('node:http');
    await new Promise(resolve => {
      const req = request(`${server.url}/api/videos`, { method: 'POST', headers: { ...auth, 'X-File-Name': 'video.mp4', 'Content-Length': bytes.length } });
      req.on('error', () => resolve()); req.write(bytes.subarray(0, 10)); setTimeout(() => req.destroy(), 50);
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await list(server.url), []);
    assert.equal((await upload(server.url, bytes)).status, 201);
    assert.equal((await list(server.url)).length, 1);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

test('chunked uploads cannot bypass the size limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-')); await writeFile(join(dir, 'keys'), 'key\n');
  const server = await start(dir, { MAX_UPLOAD_BYTES: '4' });
  try {
    const { request } = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      const req = request(`${server.url}/api/videos`, { method: 'POST', headers: { ...auth, 'X-File-Name': 'video.mp4' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.write('123'); req.end('45');
    });
    assert.equal(status, 413); assert.deepEqual(await list(server.url), []);
  } finally { await stop(server); await rm(dir, { recursive: true, force: true }); }
});

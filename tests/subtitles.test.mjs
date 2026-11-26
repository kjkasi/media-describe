import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;

const headers = { Authorization: 'Bearer key' };
test('an unconfigured whisper server fails the subtitle stage without publishing subtitles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subtitles-'));
  await writeFile(join(dir, 'keys'), 'key\n');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: process.execPath, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
    const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'video.mp4' }, body: 'fixture' })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) })).json();
    let result;
    for (let i = 0; i < 100; i++) {
      result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id);
      if (result.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.equal(result.status, 'failed');
    assert.equal(result.stage, 'subtitles');
    assert.match(result.error, /whisper/i);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).status, 404);
  } finally { child.kill(); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

test('processing a video publishes downloadable SRT and VTT from whisper without changing the source', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subtitles-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=3', '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=2', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', input]).status, 0);
  const bytes = await readFile(input); const requests = [];
  const whisper = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1') });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ segments: [{ start: 0.12, end: 0.9, text: ' Привет мир' }] }));
  });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
    const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}`, key: 'secret' }, llama: { url: '' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'video.mp4' }, body: bytes })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) })).json();
    let result;
    for (let i = 0; i < 200; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'completed', result.error);
    assert.equal((await (await fetch(url + '/api/videos', { headers })).json()).find(item => item.id === video.id).subtitles, true);
    assert.equal(requests.length, 1); assert.equal(requests[0].url, '/inference'); assert.equal(requests[0].auth, 'Bearer secret');
    assert.match(requests[0].body, /name="response_format"\r\n\r\nverbose_json/);
    assert.match(requests[0].body, /name="language"\r\n\r\nauto/);
    const audio = Buffer.from(requests[0].body, 'latin1'); const pcm = audio.indexOf('data', audio.indexOf('RIFF')) + 8;
    assert.ok(audio.subarray(pcm, pcm + 24000).every(byte => byte === 0), 'initial delayed audio must retain silence');
    assert.ok(audio.subarray(pcm + 40000, pcm + 44000).some(byte => byte !== 0));
    assert.equal(await (await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).text(), '1\n00:00:00,120 --> 00:00:00,900\nПривет мир\n');
    assert.equal(await (await fetch(`${url}/api/videos/${video.id}/subtitles.vtt`, { headers })).text(), 'WEBVTT\n\n00:00:00.120 --> 00:00:00.900\nПривет мир\n');
    assert.deepEqual(Buffer.from(await (await fetch(`${url}/api/videos/${video.id}/source`, { headers })).arrayBuffer()), bytes);
    const retry = () => fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
    assert.equal((await retry()).status, 409);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).status, 200);
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: 'http://127.0.0.1:1' }, llama: { url: '' } }) });
    const replacement = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id, confirmReplace: true }) })).json();
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).status, 404);
    for (let i = 0; i < 200; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === replacement.id); if (result.status === 'failed') break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'failed'); assert.match(result.error, /недоступен/);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.vtt`, { headers })).status, 404);
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

test('long audio is transcribed in chunks with timestamps shifted to video time', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subtitles-long-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'long.mkv');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=1:d=601', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=601', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', input]).status, 0);
  let calls = 0; let firstSamples; let failSecond = false;
  const whisper = createServer(async (req, res) => { const chunks = []; for await (const chunk of req) chunks.push(chunk); calls++; if (calls === 1) { const body = Buffer.concat(chunks); const riff = body.indexOf('RIFF'); const data = body.indexOf('data', riff); firstSamples = body.readUInt32LE(data + 4) / 2; } if (failSecond && calls === 4) { res.writeHead(503).end(); return; } res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ segments: [{ start: 0.12, end: 0.9, text: ` часть ${calls}` }] })); });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: '' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'long.mkv' }, body: await readFile(input) })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) })).json();
    let result; for (let i = 0; i < 600; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'completed', result.error); assert.equal(calls, 2); assert.equal(firstSamples, 9600000);
    assert.equal(await (await fetch(`${url}/api/videos/${video.id}/subtitles.vtt`, { headers })).text(), 'WEBVTT\n\n00:00:00.120 --> 00:00:00.900\nчасть 1\n\n00:10:00.120 --> 00:10:00.900\nчасть 2\n');
    failSecond = true;
    const other = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'other.mkv' }, body: await readFile(input) })).json();
    const failedJob = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: other.id }) })).json();
    for (let i = 0; i < 600; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === failedJob.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'failed'); assert.equal(result.stage, 'subtitles'); assert.match(result.error, /503/); assert.equal(calls, 4);
    assert.equal((await fetch(`${url}/api/videos/${other.id}/subtitles.srt`, { headers })).status, 404);
    assert.equal((await fetch(`${url}/api/videos/${other.id}/subtitles.vtt`, { headers })).status, 404);
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

test('cancelling during whisper stops the request and publishes no partial subtitles', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'subtitles-cancel-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', input]).status, 0);
  let response; let notify; const received = new Promise(resolve => { notify = resolve; });
  const whisper = createServer((req, res) => { response = res; req.resume(); req.on('end', notify); });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: '' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'input.mp4' }, body: await readFile(input) })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) })).json();
    await received; const closed = once(response, 'close');
    assert.equal((await fetch(`${url}/api/queue/${job.id}`, { method: 'DELETE', headers })).status, 200); await closed;
    const state = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id);
    assert.equal(state.status, 'cancelled');
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).status, 404);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.vtt`, { headers })).status, 404);
  } finally { response?.end(); child.kill(); await once(child, 'exit'); whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

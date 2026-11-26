import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
const headers = { Authorization: 'Bearer key' };

test('selected chapters are generated from timestamped subtitles and downloadable', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chapters-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=3', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', input]).status, 0);
  const whisper = createServer(async (req, res) => { for await (const _ of req) {} res.end(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'Привет мир' }, { start: 1, end: 2.5, text: 'Вторая тема' }] })); });
  const requests = [];
  const llama = createServer(async (req, res) => { let body = ''; for await (const part of req) body += part; requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ chapters: [{ start: 0, title: 'Введение' }, { start: 1, title: 'Вторая тема' }] }) } }] })); });
  whisper.listen(0, '127.0.0.1'); llama.listen(0, '127.0.0.1'); await Promise.all([once(whisper, 'listening'), once(llama, 'listening')]);
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: `http://127.0.0.1:${llama.address().port}`, key: 'llama-secret' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'input.mp4' }, body: await readFile(input) })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id, chapters: true }) })).json();
    let result; for (let i = 0; i < 300; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'completed', result.error);
    assert.equal(requests.length, 1); assert.equal(requests[0].url, '/v1/chat/completions'); assert.equal(requests[0].auth, 'Bearer llama-secret');
    assert.match(JSON.stringify(requests[0].body), /Привет мир/); assert.match(JSON.stringify(requests[0].body), /00:00:01/);
    assert.equal((await (await fetch(url + '/api/videos', { headers })).json()).find(item => item.id === video.id).chapters, true);
    const metadata = await (await fetch(`${url}/api/videos/${video.id}/chapters.ffmetadata`, { headers })).text();
    assert.match(metadata, /;FFMETADATA1/); assert.match(metadata, /START=0\nEND=1000\ntitle=Введение/); assert.match(metadata, /START=1000\nEND=2500\ntitle=Вторая тема/);
    assert.equal(await (await fetch(`${url}/api/videos/${video.id}/chapters.vtt`, { headers })).text(), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nВведение\n\n00:00:01.000 --> 00:00:02.500\nВторая тема\n');
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); llama.close(); await rm(dir, { recursive: true, force: true }); }
});

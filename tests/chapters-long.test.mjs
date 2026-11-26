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

test('long subtitles are combined across llama requests, and a failed part preserves only subtitles', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chapters-long-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=3', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', input]).status, 0);
  const segments = Array.from({ length: 120 }, (_, i) => ({ start: i, end: i + 0.8, text: `${i} ${'речь '.repeat(40)}` }));
  const whisper = createServer(async (req, res) => { for await (const _ of req) {} res.end(JSON.stringify({ segments })); });
  let calls = 0; let fail = false;
  const llama = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part; calls++;
    if (fail && calls === 2) { res.writeHead(503).end(); return; }
    const transcript = JSON.parse(body).messages[1].content;
    const [, h, m, s] = transcript.match(/^(\d+):(\d\d):(\d\d)\.\d{3}/);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ chapters: [{ start: +h * 3600 + +m * 60 + +s, title: `Тема ${calls}` }] }) } }] }));
  });
  whisper.listen(0, '127.0.0.1'); llama.listen(0, '127.0.0.1'); await Promise.all([once(whisper, 'listening'), once(llama, 'listening')]);
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: `http://127.0.0.1:${llama.address().port}` } }) });
    const upload = async () => (await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'input.mp4' }, body: await readFile(input) })).json());
    const run = async video => {
      const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id, chapters: true }) })).json();
      let result; for (let i = 0; i < 300; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); } return result;
    };
    const first = await upload(); const success = await run(first); assert.equal(success.status, 'completed', success.error); assert.ok(calls > 1);
    const vtt = await (await fetch(`${url}/api/videos/${first.id}/chapters.vtt`, { headers })).text(); assert.match(vtt, /Тема 1/); assert.match(vtt, /Тема 2/);
    calls = 0; fail = true; const second = await upload(); const failure = await run(second);
    assert.equal(failure.status, 'failed'); assert.equal(failure.stage, 'chapters'); assert.match(failure.error, /503/); assert.equal(calls, 2);
    assert.equal((await fetch(`${url}/api/videos/${second.id}/subtitles.vtt`, { headers })).status, 200);
    assert.equal((await fetch(`${url}/api/videos/${second.id}/subtitles.srt`, { headers })).status, 200);
    assert.equal((await fetch(`${url}/api/videos/${second.id}/chapters.vtt`, { headers })).status, 404);
    assert.equal((await fetch(`${url}/api/videos/${second.id}/chapters.ffmetadata`, { headers })).status, 404);
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); llama.close(); await rm(dir, { recursive: true, force: true }); }
});

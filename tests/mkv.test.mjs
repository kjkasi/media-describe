import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const available = [ffmpeg, ffprobe].every(bin => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0);
const headers = { Authorization: 'Bearer key' };

test('selected MKV copies every video and audio stream, replaces source subtitles and chapters, and preserves the source', { skip: !available && 'FFmpeg or ffprobe unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mkv-'));
  await writeFile(join(dir, 'keys'), 'key\n');
  await writeFile(join(dir, 'old.srt'), '1\n00:00:00,000 --> 00:00:01,000\nOld subtitle\n');
  await writeFile(join(dir, 'old.ffmetadata'), ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Old chapter\n');
  const input = join(dir, 'input.mkv');
  const make = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=2', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2', '-i', join(dir, 'old.srt'), '-i', join(dir, 'old.ffmetadata'), '-map', '0:v', '-map', '1:v', '-map', '2:a', '-map', '3:a', '-map', '4:s', '-map_chapters', '5', '-c:v', 'mpeg4', '-c:a', 'aac', '-c:s', 'srt', '-y', input]);
  assert.equal(make.status, 0, String(make.stderr));
  const bytes = await readFile(input);
  const whisper = createServer(async (req, res) => { for await (const _ of req) {} res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ segments: [{ start: 0.1, end: 0.9, text: 'New subtitle' }] })); });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('server exited'); })]);
    const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: '' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'input.mkv' }, body: bytes })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id, createMkv: true }) })).json();
    let result;
    for (let i = 0; i < 300; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'completed', result.error);
    assert.equal((await (await fetch(url + '/api/videos', { headers })).json()).find(item => item.id === video.id).mkv, true);
    const response = await fetch(`${url}/api/videos/${video.id}/video.mkv`, { headers }); assert.equal(response.status, 200);
    const output = join(dir, 'output.mkv'); await writeFile(output, Buffer.from(await response.arrayBuffer()));
    const probe = spawnSync(ffprobe, ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', output]); assert.equal(probe.status, 0, String(probe.stderr));
    const metadata = JSON.parse(String(probe.stdout));
    assert.deepEqual(metadata.streams.map(stream => [stream.codec_type, stream.codec_name]), [['video', 'mpeg4'], ['video', 'mpeg4'], ['audio', 'aac'], ['audio', 'aac'], ['subtitle', 'subrip']]);
    assert.equal(metadata.chapters.length, 0);
    const subtitles = spawnSync(ffmpeg, ['-v', 'error', '-i', output, '-map', '0:s:0', '-f', 'srt', '-']); assert.equal(subtitles.status, 0); assert.match(String(subtitles.stdout), /New subtitle/); assert.doesNotMatch(String(subtitles.stdout), /Old subtitle/);
    assert.deepEqual(Buffer.from(await (await fetch(`${url}/api/videos/${video.id}/source`, { headers })).arrayBuffer()), bytes);
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

test('uncopyable audio fails the MKV stage without publishing a partial video', { skip: !available && 'FFmpeg or ffprobe unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mkv-failure-')); await writeFile(join(dir, 'keys'), 'key\n');
  const input = join(dir, 'input.mov');
  const make = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'mpeg4', '-c:a', 'adpcm_ima_qt', '-y', input]);
  assert.equal(make.status, 0, String(make.stderr));
  const whisper = createServer(async (req, res) => { for await (const _ of req) {} res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ segments: [{ start: 0, end: 0.8, text: 'Speech' }] })); });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const child = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [chunk] = await once(child.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/model-settings', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: { url: `http://127.0.0.1:${whisper.address().port}` }, llama: { url: '' } }) });
    const video = await (await fetch(url + '/api/videos', { method: 'POST', headers: { ...headers, 'X-File-Name': 'input.mov' }, body: await readFile(input) })).json();
    const job = await (await fetch(url + '/api/queue', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: video.id, createMkv: true }) })).json();
    let result; for (let i = 0; i < 300; i++) { result = (await (await fetch(url + '/api/queue', { headers })).json()).find(item => item.id === job.id); if (['completed', 'failed'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    assert.equal(result.status, 'failed'); assert.equal(result.stage, 'mkv'); assert.match(result.error, /MKV/);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/video.mkv`, { headers })).status, 404);
    assert.equal((await fetch(`${url}/api/videos/${video.id}/subtitles.srt`, { headers })).status, 200);
    await assert.rejects(readFile(join(dir, 'data', 'results', video.id, 'video.mkv.part')), { code: 'ENOENT' });
  } finally { child.kill(); await once(child, 'exit'); whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

test('aborting the MKV FFmpeg stage removes its partial output and preserves completed results', { skip: !available && 'FFmpeg or ffprobe unavailable' }, async () => {
  const { mkdir, access } = await import('node:fs/promises');
  const { createMkv } = await import('../dist/server/mkv.js');
  const dir = await mkdtemp(join(tmpdir(), 'mkv-cancel-'));
  const results = join(dir, 'results', 'video');
  await mkdir(results, { recursive: true }); await mkdir(join(dir, 'sources'));
  const source = join(dir, 'sources', 'video');
  const make = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'matroska', '-y', source]);
  assert.equal(make.status, 0, String(make.stderr));
  await writeFile(join(results, 'subtitles.srt'), '1\n00:00:00,000 --> 00:00:01,000\nSpeech\n');
  const chapter = join(results, 'chapters.ffmetadata');
  await writeFile(chapter, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Intro\n');
  try {
    const controller = new AbortController();
    const processing = createMkv(dir, 'video', chapter, controller.signal);
    setImmediate(() => controller.abort());
    await assert.rejects(processing);
    assert.equal(controller.signal.aborted, true);
    await access(join(results, 'subtitles.srt')); await access(chapter); await access(source);
    await assert.rejects(access(join(results, 'video.mkv.part')), { code: 'ENOENT' });
    await assert.rejects(access(join(results, 'video.mkv')), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

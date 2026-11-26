import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';

test('browser remembers a valid key and rejects an invalid key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-access-'));
  await writeFile(join(dir, 'keys'), 'valid-key\n');
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const [chunk] = await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(([code]) => { throw new Error(`Server exited before listening (${code})`); })]);
    const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const page = await browser.newPage();
    page.on('console', message => { if (message.type() === 'error') console.error('Browser console:', message.text()); });
    page.on('pageerror', error => console.error('Browser error:', error));
    await page.goto(`http://127.0.0.1:${port}`);
    await page.getByLabel('Ключ доступа').fill('wrong-key');
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByText('Недействительный ключ').waitFor();
    await page.getByLabel('Ключ доступа').fill('valid-key');
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByText('Библиотека пуста').waitFor();
    await page.reload();
    await page.getByText('Библиотека пуста').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Войти' }).count(), 0);
  } finally {
    await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await rm(dir, { recursive: true, force: true });
  }
});

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const hasFfmpeg = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0;
test('browser uploads and downloads a source video', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-upload-'));
  await writeFile(join(dir, 'keys'), 'valid-key\n');
  const file = join(dir, 'video.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=0.2', '-c:v', 'mpeg4', '-y', file]).status, 0);
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const [chunk] = await once(server.stdout, 'data');
    const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${port}`);
    await page.getByLabel('Ключ доступа').fill('valid-key'); await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByLabel('Исходное видео').setInputFiles(file);
    await page.getByRole('button', { name: 'Загрузить' }).click();
    await page.getByText('video.mp4').waitFor();
    await page.getByLabel('Адрес whisper.cpp').fill('http://127.0.0.1:1');
    await page.getByRole('button', { name: 'Сохранить настройки' }).click();
    await page.getByText('whisper.cpp: недоступен').waitFor();
    await page.reload();
    await page.getByText('video.mp4').waitFor();
    await page.getByText('whisper.cpp: недоступен').waitFor();
    assert.equal(await page.getByLabel('Адрес whisper.cpp').inputValue(), 'http://127.0.0.1:1');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Скачать' }).click()]);
    assert.equal(download.suggestedFilename(), 'video.mp4');
    const { readFile } = await import('node:fs/promises');
    assert.deepEqual(await readFile(await download.path()), await readFile(file));
  } finally { await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); } await rm(dir, { recursive: true, force: true }); }
});

test('users can save model settings and see server availability without exposing keys', async () => {
  const { createServer } = await import('node:http');
  const model = createServer((req, res) => res.writeHead(req.url === '/health' && req.headers.authorization === 'Bearer secret' ? 200 : 401).end());
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'browser-models-'));
  await writeFile(join(dir, 'keys'), 'valid-key\n');
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: dir, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const [chunk] = await once(server.stdout, 'data');
    const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}`);
    await page.getByLabel('Ключ доступа').fill('valid-key');
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByLabel('Адрес whisper.cpp').fill(`http://127.0.0.1:${model.address().port}`);
    await page.getByLabel('Ключ whisper.cpp', { exact: true }).fill('secret');
    await page.getByRole('button', { name: 'Сохранить настройки' }).click();
    await page.getByText('whisper.cpp: доступен').waitFor();
    await page.getByText('llama.cpp: не настроен').waitFor();
    assert.equal(await page.getByLabel('Ключ whisper.cpp', { exact: true }).inputValue(), '');
    await page.reload();
    await page.getByText('whisper.cpp: доступен').waitFor();
    assert.equal(await page.getByLabel('Ключ whisper.cpp', { exact: true }).inputValue(), '');
  } finally {
    await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await new Promise(resolve => model.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('users see shared queue changes without reloading', async () => {
  const { createServer } = await import('node:http');
  const pending = []; const processor = createServer((req, res) => { pending.push(res); req.resume(); });
  processor.listen(0, '127.0.0.1'); await once(processor, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'browser-queue-')); await writeFile(join(dir, 'keys'), 'valid-key\n');
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: dir, PORT: '0', FFMPEG_PATH: process.execPath, QUEUE_TEST_PROCESSOR_URL: `http://127.0.0.1:${processor.address().port}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const [chunk] = await once(server.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    await fetch(url + '/api/videos', { method: 'POST', headers: { Authorization: 'Bearer valid-key', 'X-File-Name': 'shared.mp4' }, body: 'fixture' });
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const first = await browser.newPage(), second = await browser.newPage();
    for (const page of [first, second]) { await page.goto(url); await page.getByLabel('Ключ доступа').fill('valid-key'); await page.getByRole('button', { name: 'Войти' }).click(); await page.getByText('shared.mp4').waitFor(); }
    await first.getByRole('button', { name: 'В очередь' }).click();
    await second.getByText('Выполняется: обработка').waitFor({ timeout: 10000 });
    pending[0].end('ok'); await second.getByText('Завершено').waitFor({ timeout: 10000 });
    await first.getByText('Завершено').waitFor({ timeout: 10000 });
    first.once('dialog', dialog => { assert.match(dialog.message(), /старые результаты/); return dialog.dismiss(); });
    await first.getByRole('button', { name: 'В очередь' }).click();
    assert.equal(pending.length, 1);
    first.once('dialog', dialog => dialog.accept());
    await first.getByRole('button', { name: 'В очередь' }).click();
    await second.getByText('Выполняется: обработка').waitFor({ timeout: 10000 });
    first.once('dialog', dialog => dialog.dismiss());
    await first.getByRole('button', { name: 'Удалить видео' }).click();
    assert.equal(await first.getByText('shared.mp4', { exact: false }).count() > 0, true);
    first.once('dialog', dialog => { assert.match(dialog.message(), /удал/i); return dialog.accept(); });
    await first.getByRole('button', { name: 'Удалить видео' }).click();
    await second.getByText('Библиотека пуста').waitFor({ timeout: 10000 });
  } finally { for (const res of pending) res.end(); await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); } processor.close(); await rm(dir, { recursive: true, force: true }); }
});

test('browser downloads generated SRT and VTT subtitles', { skip: !hasFfmpeg && 'FFmpeg unavailable' }, async () => {
  const { createServer } = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const whisper = createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ segments: [{ start: 0, end: 0.5, text: 'Привет' }] }))); });
  whisper.listen(0, '127.0.0.1'); await once(whisper, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'browser-subtitles-')); await writeFile(join(dir, 'keys'), 'valid-key\n');
  const file = join(dir, 'video.mp4');
  assert.equal(spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:d=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', file]).status, 0);
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let browser;
  try {
    const [chunk] = await once(server.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const page = await browser.newPage(); await page.goto(url);
    await page.getByLabel('Ключ доступа').fill('valid-key'); await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByLabel('Адрес whisper.cpp').fill(`http://127.0.0.1:${whisper.address().port}`); await page.getByRole('button', { name: 'Сохранить настройки' }).click();
    await page.getByLabel('Исходное видео').setInputFiles(file); await page.getByRole('button', { name: 'Загрузить' }).click(); await page.getByText('video.mp4').waitFor();
    await page.getByRole('button', { name: 'В очередь' }).click(); await page.getByText('Завершено').waitFor({ timeout: 15000 });
    for (const format of ['SRT', 'VTT']) {
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: `Скачать ${format}` }).click()]);
      assert.match(await readFile(await download.path(), 'utf8'), /Привет/);
    }
    const video = (await (await fetch(url + '/api/videos', { headers: { Authorization: 'Bearer valid-key' } })).json())[0];
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Удалить видео' }).click();
    await page.getByText('Библиотека пуста').waitFor();
    for (const path of ['source', 'subtitles.srt', 'subtitles.vtt']) {
      assert.equal((await fetch(`${url}/api/videos/${video.id}/${path}`, { headers: { Authorization: 'Bearer valid-key' } })).status, 404);
    }
  } finally { await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); } whisper.close(); await rm(dir, { recursive: true, force: true }); }
});

test('source downloads use browser streaming without exposing the access key in the URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-stream-')); await writeFile(join(dir, 'keys'), 'valid-key\n');
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: dir, PORT: '0', FFMPEG_PATH: process.execPath }, stdio: ['ignore', 'pipe', 'inherit'] }); let browser;
  try {
    const [chunk] = await once(server.stdout, 'data'); const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    assert.equal((await fetch(url + '/api/videos', { method: 'POST', headers: { Authorization: 'Bearer valid-key', 'X-File-Name': 'source.mp4' }, body: 'fixture' })).status, 201);
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}); const page = await browser.newPage(); await page.goto(url);
    await page.getByLabel('Ключ доступа').fill('valid-key'); await page.getByRole('button', { name: 'Войти' }).click(); await page.getByText('source.mp4').waitFor();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Скачать', exact: true }).click()]);
    assert.match(download.url(), /^http/); assert.doesNotMatch(download.url(), /valid-key/); assert.equal(download.suggestedFilename(), 'source.mp4');
  } finally { await browser?.close(); if (server.exitCode === null) { server.kill(); await once(server, 'exit'); } await rm(dir, { recursive: true, force: true }); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const available = [ffmpeg, ffprobe].every(bin => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0);

test('two users process and download subtitles, chapters and MKV through the browser', { skip: !available && 'FFmpeg or ffprobe unavailable', timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-end-to-end-'));
  let releaseWhisper;
  const whisper = createServer(async (req, res) => {
    if (req.url === '/health') return res.end('ok');
    for await (const _ of req) {}
    releaseWhisper = () => res.end(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'Привет мир' }, { start: 1, end: 2.5, text: 'Вторая тема' }] }));
  });
  const llama = createServer(async (req, res) => {
    if (req.url === '/health') return res.end('ok');
    for await (const _ of req) {}
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ chapters: [{ start: 0, title: 'Введение' }, { start: 1, title: 'Вторая тема' }] }) } }] }));
  });
  let server, browser;
  try {
    await writeFile(join(dir, 'keys'), 'first-key\nsecond-key\n');
    const source = join(dir, 'input.mp4');
    const make = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=3', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', source]);
    assert.equal(make.status, 0, String(make.stderr));
    whisper.listen(0, '127.0.0.1'); llama.listen(0, '127.0.0.1');
    await Promise.all([once(whisper, 'listening'), once(llama, 'listening')]);
    server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: join(dir, 'data'), PORT: '0', FFMPEG_PATH: ffmpeg, QUEUE_TEST_PROCESSOR_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const [chunk] = await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw new Error('server exited before listening'); })]);
    const url = `http://127.0.0.1:${String(chunk).match(/Listening on (\d+)/)[1]}`;
    browser = await chromium.launch(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {});
    const first = await browser.newPage(), second = await browser.newPage();
    for (const [page, key] of [[first, 'first-key'], [second, 'second-key']]) {
      await page.goto(url); await page.getByLabel('Ключ доступа').fill(key); await page.getByRole('button', { name: 'Войти' }).click();
      await page.getByText('Библиотека пуста').waitFor();
    }
    await first.getByLabel('Адрес whisper.cpp').fill(`http://127.0.0.1:${whisper.address().port}`);
    await first.getByLabel('Адрес llama.cpp').fill(`http://127.0.0.1:${llama.address().port}`);
    await first.getByRole('button', { name: 'Сохранить настройки' }).click();
    await first.getByText('llama.cpp: доступен').waitFor();
    await first.getByLabel('Исходное видео').setInputFiles(source);
    await first.getByRole('button', { name: 'Загрузить' }).click();
    await first.getByText('input.mp4', { exact: false }).first().waitFor();
    await second.getByText('input.mp4', { exact: false }).first().waitFor({ timeout: 10000 });
    await first.getByLabel('Создать главы').check(); await first.getByLabel('Создать MKV').check();
    await first.getByRole('button', { name: 'В очередь' }).click();
    await second.getByText('Выполняется: субтитры').waitFor({ timeout: 10000 });
    assert.equal(typeof releaseWhisper, 'function'); releaseWhisper();
    await second.getByText('Завершено').waitFor({ timeout: 20000 });
    const download = async name => {
      const [item] = await Promise.all([second.waitForEvent('download'), second.getByRole('button', { name, exact: true }).click()]);
      return readFile(await item.path());
    };
    assert.deepEqual(await download('Скачать'), await readFile(source));
    for (const name of ['Скачать SRT', 'Скачать VTT']) assert.match(String(await download(name)), /Привет мир/);
    for (const name of ['Скачать главы ffmetadata', 'Скачать главы VTT']) assert.match(String(await download(name)), /Введение/);
    const output = join(dir, 'result.mkv'); await writeFile(output, await download('Скачать MKV'));
    const probe = spawnSync(ffprobe, ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', output]);
    assert.equal(probe.status, 0, String(probe.stderr));
    const info = JSON.parse(String(probe.stdout));
    assert.equal(info.streams.filter(stream => stream.codec_type === 'subtitle').length, 1);
    assert.deepEqual(info.chapters.map(chapter => chapter.tags.title), ['Введение', 'Вторая тема']);
  } finally {
    releaseWhisper?.(); await browser?.close();
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await Promise.all([new Promise(resolve => whisper.close(resolve)), new Promise(resolve => llama.close(resolve))]);
    await rm(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';

test('browser remembers a valid key and rejects an invalid key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-access-'));
  await writeFile(join(dir, 'keys'), 'valid-key\n');
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), DATA_DIR: dir, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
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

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
  const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, KEYS_FILE: join(dir, 'keys'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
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

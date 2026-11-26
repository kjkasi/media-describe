import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function start(keysFile) {
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    env: { ...process.env, KEYS_FILE: keysFile, DATA_DIR: join(keysFile, '..', 'data'), PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  });
  const [chunk] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code]) => { throw new Error(`Server exited before listening (${code})`); })]);
  const port = Number(String(chunk).match(/Listening on (\d+)/)?.[1]);
  assert.ok(port, 'server reports its port');
  return { child, url: `http://127.0.0.1:${port}` };
}

test('valid keys access the same empty library; missing and invalid keys are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'access-'));
  await writeFile(join(dir, 'keys'), 'first-key\nsecond-key\n');
  const { child, url } = await start(join(dir, 'keys'));
  try {
    for (const key of [undefined, 'wrong-key']) {
      const response = await fetch(`${url}/api/videos`, { headers: key ? { Authorization: `Bearer ${key}` } : {} });
      assert.equal(response.status, 401);
    }
    for (const key of ['first-key', 'second-key']) {
      const response = await fetch(`${url}/api/videos`, { headers: { Authorization: `Bearer ${key}` } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), []);
    }
  } finally { child.kill(); await once(child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

test('key file changes take effect only after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'access-'));
  const file = join(dir, 'keys');
  await writeFile(file, 'old-key\n');
  let server = await start(file);
  const status = (key) => fetch(`${server.url}/api/videos`, { headers: { Authorization: `Bearer ${key}` } }).then(r => r.status);
  try {
    await writeFile(file, 'new-key\n');
    assert.equal(await status('old-key'), 200);
    assert.equal(await status('new-key'), 401);
    server.child.kill(); await once(server.child, 'exit');
    server = await start(file);
    assert.equal(await status('old-key'), 401);
    assert.equal(await status('new-key'), 200);
  } finally { server.child.kill(); await once(server.child, 'exit'); await rm(dir, { recursive: true, force: true }); }
});

import { createServer } from 'node:http';
import { readFileSync, createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { handleModelSettings, handleModelStatus } from './model-settings.js';

const keysFile = process.env.KEYS_FILE;
if (!keysFile) throw new Error('KEYS_FILE must point to the key file');
const keys = new Set(readFileSync(keysFile, 'utf8').split(/\r?\n/).map(key => key.trim()).filter(Boolean));
const clientDir = process.env.CLIENT_DIR || join(process.cwd(), 'dist/client');
const server = createServer((req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ') || !keys.has(authorization.slice(7))) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Unauthorized"}');
      return;
    }
    if (path === '/api/model-settings/status') {
      void handleModelStatus(req, res);
      return;
    }
    if (path === '/api/model-settings') {
      void handleModelSettings(req, res);
      return;
    }
    if (req.method === 'GET' && path === '/api/videos') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('[]');
      return;
    }
    res.writeHead(404).end();
    return;
  }
  const file = path === '/main.js' ? 'main.js' : path === '/' || path === '/index.html' ? 'index.html' : '';
  if (!file || !existsSync(join(clientDir, file))) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' });
  createReadStream(join(clientDir, file)).pipe(res);
});
server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`Listening on ${address.port}`);
});

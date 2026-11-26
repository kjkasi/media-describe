import { createServer } from 'node:http';
import { readFileSync, createReadStream, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { handleModelSettings, handleModelStatus } from './model-settings.js';
import { createQueue } from './queue.js';

const keysFile = process.env.KEYS_FILE;
if (!keysFile) throw new Error('KEYS_FILE must point to the key file');
const keys = new Set(readFileSync(keysFile, 'utf8').split(/\r?\n/).map(key => key.trim()).filter(Boolean));
const clientDir = process.env.CLIENT_DIR || join(process.cwd(), 'dist/client');
const dataDir = process.env.DATA_DIR || join(process.cwd(), 'data');
const sourceDir = join(dataDir, 'sources');
mkdirSync(sourceDir, { recursive: true });
for (const file of readdirSync(sourceDir)) if (file.endsWith('.part')) rmSync(join(sourceDir, file), { force: true });
const resultsDir = join(dataDir, 'results');
mkdirSync(resultsDir, { recursive: true });
for (const entry of readdirSync(resultsDir, { withFileTypes: true })) {
  if (entry.name.startsWith('.subtitles-')) rmSync(join(resultsDir, entry.name), { recursive: true, force: true });
  else if (entry.isDirectory()) {
    for (const file of readdirSync(join(resultsDir, entry.name))) if (file.startsWith('.chapters-')) rmSync(join(resultsDir, entry.name, file), { recursive: true, force: true });
    rmSync(join(resultsDir, entry.name, 'video.mkv.part'), { force: true });
  }
}
const db = new DatabaseSync(join(dataDir, 'library.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS videos (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
const handleQueue = createQueue(db, dataDir);
const maxUpload = Number(process.env.MAX_UPLOAD_BYTES || 10737418240);
if (!Number.isSafeInteger(maxUpload) || maxUpload < 1) throw new Error('MAX_UPLOAD_BYTES must be a positive integer');

function validateVideo(file: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-f', 'null', '-'], { stdio: 'ignore' });
    ffmpeg.once('error', reject);
    ffmpeg.once('close', code => resolve(code === 0));
  });
}
function error(res: import('node:http').ServerResponse, status: number, message: string) {
  if (!res.headersSent && !res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: message }));
}
function streamFile(file: string, res: import('node:http').ServerResponse) {
  const stream = createReadStream(file);
  stream.on('error', () => { if (!res.headersSent) res.writeHead(404).end(); else res.destroy(); });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
const downloadTickets = new Map<string, { path: string; expires: number }>();
const downloadPath = /^\/api\/videos\/[0-9a-f-]+\/(?:source|video\.mkv|subtitles\.(?:srt|vtt)|chapters\.(?:ffmetadata|vtt))$/;
const server = createServer(async (req, res) => {
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const path = requestUrl.pathname;
  if (path.startsWith('/api/')) {
    const authorization = req.headers.authorization;
    const ticket = req.method === 'GET' && downloadPath.test(path) ? requestUrl.searchParams.get('ticket') : null;
    const grant = ticket ? downloadTickets.get(ticket) : undefined;
    const authorizedTicket = !!grant && grant.path === path && grant.expires > Date.now();
    if (authorizedTicket) downloadTickets.delete(ticket!);
    if (!authorizedTicket && (!authorization?.startsWith('Bearer ') || !keys.has(authorization.slice(7)))) {
      error(res, 401, 'Unauthorized'); return;
    }
    if (req.method === 'POST' && path === '/api/download-ticket') {
      let text = '';
      try {
        for await (const chunk of req) { text += chunk; if (text.length > 4096) throw new Error(); }
        const body = JSON.parse(text) as { path?: unknown };
        if (typeof body.path !== 'string' || !downloadPath.test(body.path)) throw new Error();
        const now = Date.now();
        for (const [key, item] of downloadTickets) if (item.expires <= now) downloadTickets.delete(key);
        const token = randomUUID(); downloadTickets.set(token, { path: body.path, expires: now + 60_000 });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end(JSON.stringify({ downloadUrl: `${body.path}?ticket=${token}` }));
      } catch { error(res, 400, 'Некорректный запрос'); }
      return;
    }
    if (downloadPath.test(path)) { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); }
    if (await handleQueue(req, res, path)) return;
    if (path === '/api/model-settings/status') {
      void handleModelStatus(req, res);
      return;
    }
    if (path === '/api/model-settings') {
      void handleModelSettings(req, res);
      return;
    }
    if (req.method === 'GET' && path === '/api/videos') {
      const videos = db.prepare('SELECT id, name FROM videos ORDER BY rowid').all() as { id: string; name: string }[];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(videos.map(video => ({ ...video, subtitles: existsSync(join(dataDir, 'results', video.id, 'subtitles.srt')) && existsSync(join(dataDir, 'results', video.id, 'subtitles.vtt')), chapters: existsSync(join(dataDir, 'results', video.id, 'chapters', 'chapters.ffmetadata')) && existsSync(join(dataDir, 'results', video.id, 'chapters', 'chapters.vtt')), mkv: existsSync(join(dataDir, 'results', video.id, 'video.mkv')) })))); return;
    }
    if (req.method === 'POST' && path === '/api/videos') {
      let name: string;
      try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { error(res, 400, 'Некорректное имя файла'); req.resume(); return; }
      if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name)) { error(res, 400, 'Некорректное имя файла'); req.resume(); return; }
      if (Number(req.headers['content-length']) > maxUpload) { error(res, 413, 'Превышен максимальный размер загрузки'); req.resume(); return; }
      const id = randomUUID(); const temp = join(sourceDir, `${id}.part`); const final = join(sourceDir, id);
      let published = false;
      try {
        const file = await open(temp, 'wx');
        try {
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > maxUpload) { error(res, 413, 'Превышен максимальный размер загрузки'); req.resume(); return; }
            await file.writeFile(chunk);
          }
        } finally { await file.close(); }
        if (!req.complete || res.destroyed) return;
        if (!await validateVideo(temp)) { error(res, 422, 'Файл повреждён, не поддерживается или не содержит видеодорожку'); return; }
        if (res.destroyed) return;
        await rename(temp, final);
        db.prepare('INSERT INTO videos (id, name) VALUES (?, ?)').run(id, name);
        published = true;
        res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ id, name }));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const message = err instanceof Error ? err.message : '';
        error(res, 500, code === 'ENOSPC' || code === 'EDQUOT' || /database or disk is full/i.test(message) ? 'Недостаточно места для загрузки' : 'Не удалось загрузить или проверить видео');
      } finally {
        await unlink(temp).catch(() => {});
        if (!published) await unlink(final).catch(() => {});
      }
      return;
    }
    const chapter = path.match(/^\/api\/videos\/([0-9a-f-]+)\/chapters\.(ffmetadata|vtt)$/);
    if (req.method === 'GET' && chapter) {
      const file = join(dataDir, 'results', chapter[1], 'chapters', `chapters.${chapter[2]}`);
      if (!db.prepare('SELECT id FROM videos WHERE id = ?').get(chapter[1]) || !existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': chapter[2] === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="chapters.${chapter[2]}"` });
      streamFile(file, res); return;
    }
    const mkv = path.match(/^\/api\/videos\/([0-9a-f-]+)\/video\.mkv$/);
    if (req.method === 'GET' && mkv) {
      const file = join(dataDir, 'results', mkv[1], 'video.mkv');
      if (!db.prepare('SELECT id FROM videos WHERE id = ?').get(mkv[1]) || !existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Disposition': 'attachment; filename="video.mkv"' });
      streamFile(file, res); return;
    }
    const subtitle = path.match(/^\/api\/videos\/([0-9a-f-]+)\/subtitles\.(srt|vtt)$/);
    if (req.method === 'GET' && subtitle) {
      const file = join(dataDir, 'results', subtitle[1], `subtitles.${subtitle[2]}`);
      if (!db.prepare('SELECT id FROM videos WHERE id = ?').get(subtitle[1]) || !existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': subtitle[2] === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8', 'Content-Disposition': `attachment; filename="subtitles.${subtitle[2]}"` });
      streamFile(file, res); return;
    }
    const match = path.match(/^\/api\/videos\/([0-9a-f-]+)\/source$/);
    if (req.method === 'GET' && match) {
      const video = db.prepare('SELECT name FROM videos WHERE id = ?').get(match[1]) as { name: string } | undefined;
      if (!video || !existsSync(join(sourceDir, match[1]))) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(video.name)}` });
      streamFile(join(sourceDir, match[1]), res); return;
    }
    res.writeHead(404).end(); return;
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

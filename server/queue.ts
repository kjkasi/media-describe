import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createSubtitles } from './subtitles.js';
import { createChapters } from './chapters.js';
import { createMkv } from './mkv.js';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

type Job = { id: string; videoId: string; name: string; status: string; stage: string | null; error: string | null; createMkv: number };

export function createQueue(db: DatabaseSync, dataDir: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, stage TEXT, error TEXT, position INTEGER NOT NULL);
    UPDATE jobs SET status = 'interrupted', stage = NULL, error = 'Обработка прервана перезапуском' WHERE status = 'running'`);
  const columns = db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'chapters')) db.exec('ALTER TABLE jobs ADD COLUMN chapters INTEGER NOT NULL DEFAULT 0');
  if (!columns.some(column => column.name === 'create_mkv')) db.exec('ALTER TABLE jobs ADD COLUMN create_mkv INTEGER NOT NULL DEFAULT 0');
  let pendingFailure: { id: string; message: string } | undefined;
  const list = () => (db.prepare(`SELECT jobs.id, video_id AS videoId, videos.name, status, stage, error, create_mkv AS createMkv FROM jobs JOIN videos ON videos.id = jobs.video_id ORDER BY position`).all() as Job[]).map(job => pendingFailure?.id === job.id ? { ...job, status: 'failed', error: pendingFailure.message } : job);
  let busy = false;
  let active: { job: Job; controller: AbortController; done: Promise<void> } | undefined;
  const deleting = new Set<string>();
  async function run() {
    if (busy) return;
    if (pendingFailure) {
      try {
        db.prepare("UPDATE jobs SET status = 'failed', error = ? WHERE id = ? AND status IN ('waiting', 'running')").run(pendingFailure.message, pendingFailure.id);
        pendingFailure = undefined;
      } catch { setTimeout(() => void run(), 2000); return; }
    }
    let job: Job | undefined;
    try { job = list().find(item => item.status === 'waiting'); }
    catch { setTimeout(() => void run(), 2000); return; }
    if (!job) return;
    busy = true;
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    active = { job, controller, done };
    try {
      db.prepare("UPDATE jobs SET status = 'running', stage = ? WHERE id = ?").run(process.env.QUEUE_TEST_PROCESSOR_URL ? 'processing' : 'subtitles', job.id);
      const url = process.env.QUEUE_TEST_PROCESSOR_URL;
      if (url) {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: job.videoId, jobId: job.id }), signal: controller.signal });
        if (!response.ok) throw new Error('Ошибка тестового обработчика');
      } else {
        await createSubtitles(dataDir, job.videoId, controller.signal);
        controller.signal.throwIfAborted();
        const options = db.prepare('SELECT chapters FROM jobs WHERE id = ?').get(job.id) as { chapters: number };
        if (options.chapters) {
          db.prepare("UPDATE jobs SET stage = 'chapters' WHERE id = ?").run(job.id);
          await createChapters(dataDir, job.videoId, controller.signal);
        }
        controller.signal.throwIfAborted();
        if (job.createMkv) {
          db.prepare("UPDATE jobs SET stage = 'mkv' WHERE id = ?").run(job.id);
          await createMkv(dataDir, job.videoId, options.chapters ? join(dataDir, 'results', job.videoId, 'chapters', 'chapters.ffmetadata') : undefined, controller.signal);
        }
      }
      db.prepare("UPDATE jobs SET status = 'completed', stage = NULL WHERE id = ? AND status = 'running'").run(job.id);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const message = err instanceof Error ? err.message : 'Ошибка обработки';
      const failure = code === 'ENOSPC' || code === 'EDQUOT' || /database or disk is full/i.test(message) ? 'Недостаточно места для обработки' : message;
      try { db.prepare("UPDATE jobs SET status = 'failed', error = ? WHERE id = ? AND status IN ('waiting', 'running')").run(failure, job.id); }
      catch (writeError) {
        const writeCode = (writeError as NodeJS.ErrnoException)?.code;
        const writeMessage = writeError instanceof Error ? writeError.message : '';
        pendingFailure = { id: job.id, message: writeCode === 'ENOSPC' || writeCode === 'EDQUOT' || /database or disk is full/i.test(writeMessage) ? 'Недостаточно места для обработки' : failure };
      }
    } finally { active = undefined; busy = false; finish(); if (pendingFailure) setTimeout(() => void run(), 2000); else setImmediate(() => void run()); }
  }
  setImmediate(() => void run());
  const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> => {
    const video = path.match(/^\/api\/videos\/([0-9a-f-]+)$/);
    if (req.method === 'DELETE' && video) {
      let body: { confirm?: unknown };
      try { let text = ''; for await (const chunk of req) { text += chunk; if (text.length > 4096) throw new Error(); } body = text ? JSON.parse(text) : {}; }
      catch { send(res, 400, { error: 'Некорректный запрос' }); return true; }
      const id = video[1];
      if (!db.prepare('SELECT id FROM videos WHERE id = ?').get(id)) { send(res, 404, { error: 'Видео не найдено' }); return true; }
      if (body?.confirm !== true) { send(res, 409, { error: 'Подтвердите удаление видео и результатов' }); return true; }
      if (deleting.has(id)) { send(res, 409, { error: 'Видео уже удаляется' }); return true; }
      deleting.add(id);
      try {
        db.prepare("UPDATE jobs SET status = 'cancelled', stage = NULL WHERE video_id = ? AND status IN ('waiting', 'running')").run(id);
        if (active?.job.videoId === id) { const current = active; current.controller.abort(); await current.done; }
        rmSync(join(dataDir, 'results', id), { recursive: true, force: true });
        rmSync(join(dataDir, 'sources', id), { force: true });
        db.prepare('DELETE FROM jobs WHERE video_id = ?').run(id);
        db.prepare('DELETE FROM videos WHERE id = ?').run(id);
        send(res, 200, { ok: true });
      } catch { send(res, 500, { error: 'Не удалось удалить видео и результаты' }); }
      finally { deleting.delete(id); }
      return true;
    }
    if (path !== '/api/queue' && !path.startsWith('/api/queue/')) return false;
    if (req.method === 'GET' && path === '/api/queue') { send(res, 200, list()); return true; }
    const match = path.match(/^\/api\/queue\/([0-9a-f-]+)(\/move)?$/);
    if (req.method === 'DELETE' && match && !match[2]) {
      const changed = db.prepare("UPDATE jobs SET status = 'cancelled', stage = NULL WHERE id = ? AND status IN ('waiting', 'running')").run(match[1]);
      if (changed.changes && active?.job.id === match[1]) active.controller.abort();
      send(res, changed.changes ? 200 : 409, changed.changes ? { ok: true } : { error: 'Можно отменить только ожидающее или выполняющееся задание' }); return true;
    }
    if (req.method === 'POST' && (path === '/api/queue' || (match && match[2]))) {
      let body: { videoId?: unknown; beforeId?: unknown; confirmReplace?: unknown; chapters?: unknown; createMkv?: unknown };
      try { let text = ''; for await (const chunk of req) { text += chunk; if (text.length > 4096) throw new Error(); } body = JSON.parse(text); if (!body || typeof body !== 'object') throw new Error(); }
      catch { send(res, 400, { error: 'Некорректный запрос' }); return true; }
      if (path === '/api/queue') {
        if (body.createMkv !== undefined && typeof body.createMkv !== 'boolean') { send(res, 400, { error: 'Некорректный выбор MKV' }); return true; }
        if (typeof body.videoId !== 'string' || !db.prepare('SELECT id FROM videos WHERE id = ?').get(body.videoId)) { send(res, 404, { error: 'Видео не найдено' }); return true; }
        if (deleting.has(body.videoId) || active?.job.videoId === body.videoId || db.prepare("SELECT id FROM jobs WHERE video_id = ? AND status IN ('waiting', 'running')").get(body.videoId)) { send(res, 409, { error: 'Видео уже в очереди' }); return true; }
        if (body.chapters !== undefined && typeof body.chapters !== 'boolean') { send(res, 400, { error: 'Некорректный выбор глав' }); return true; }
        const results = join(dataDir, 'results', body.videoId);
        if ((existsSync(results) || db.prepare('SELECT id FROM jobs WHERE video_id = ?').get(body.videoId)) && body.confirmReplace !== true) { send(res, 409, { error: 'Подтвердите удаление всех старых результатов' }); return true; }
        if (existsSync(results)) {
          try { rmSync(results, { recursive: true, force: true }); } catch { send(res, 500, { error: 'Не удалось удалить старые результаты' }); return true; }
        }
        const id = randomUUID();
        db.prepare("INSERT INTO jobs (id, video_id, status, position, chapters, create_mkv) VALUES (?, ?, 'waiting', (SELECT COALESCE(MAX(position), 0) + 1 FROM jobs), ?, ?)").run(id, body.videoId, body.chapters ? 1 : 0, body.createMkv ? 1 : 0);
        const job = list().find(item => item.id === id); send(res, 201, job); setImmediate(() => void run()); return true;
      }
      const waiting = list().filter(item => item.status === 'waiting');
      const from = waiting.findIndex(item => item.id === match![1]); const to = waiting.findIndex(item => item.id === body.beforeId);
      if (from < 0 || to < 0 || from === to) { send(res, 409, { error: 'Можно перемещать только ожидающие задания' }); return true; }
      const positions = db.prepare("SELECT position FROM jobs WHERE status = 'waiting' ORDER BY position").all() as { position: number }[];
      const [item] = waiting.splice(from, 1); const target = waiting.findIndex(job => job.id === body.beforeId); waiting.splice(target, 0, item);
      const update = db.prepare('UPDATE jobs SET position = ? WHERE id = ?');
      db.exec('BEGIN'); try { waiting.forEach((job, i) => update.run(positions[i].position, job.id)); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
      send(res, 200, { ok: true }); return true;
    }
    send(res, 404, { error: 'Не найдено' }); return true;
  };
}

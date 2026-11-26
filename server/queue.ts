import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createSubtitles } from './subtitles.js';
import { createChapters } from './chapters.js';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

type Job = { id: string; videoId: string; name: string; status: string; stage: string | null; error: string | null };

export function createQueue(db: DatabaseSync, dataDir: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, status TEXT NOT NULL, stage TEXT, error TEXT, position INTEGER NOT NULL);
    UPDATE jobs SET status = 'interrupted', stage = NULL, error = 'Обработка прервана перезапуском' WHERE status = 'running'`);
  if (!(db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).some(column => column.name === 'chapters')) db.exec('ALTER TABLE jobs ADD COLUMN chapters INTEGER NOT NULL DEFAULT 0');
  const list = () => db.prepare(`SELECT jobs.id, video_id AS videoId, videos.name, status, stage, error FROM jobs JOIN videos ON videos.id = jobs.video_id ORDER BY position`).all() as Job[];
  let busy = false;
  async function run() {
    if (busy) return;
    const job = list().find(item => item.status === 'waiting');
    if (!job) return;
    busy = true;
    db.prepare("UPDATE jobs SET status = 'running', stage = ? WHERE id = ?").run(process.env.QUEUE_TEST_PROCESSOR_URL ? 'processing' : 'subtitles', job.id);
    try {
      const url = process.env.QUEUE_TEST_PROCESSOR_URL;
      if (url) {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: job.videoId, jobId: job.id }) });
        if (!response.ok) throw new Error('Ошибка тестового обработчика');
      } else {
        await createSubtitles(dataDir, job.videoId);
        const options = db.prepare('SELECT chapters FROM jobs WHERE id = ?').get(job.id) as { chapters: number };
        if (options.chapters) {
          db.prepare("UPDATE jobs SET stage = 'chapters' WHERE id = ?").run(job.id);
          await createChapters(dataDir, job.videoId);
        }
      }
      db.prepare("UPDATE jobs SET status = 'completed', stage = NULL WHERE id = ?").run(job.id);
    } catch (err) {
      db.prepare("UPDATE jobs SET status = 'failed', error = ? WHERE id = ?").run(err instanceof Error ? err.message : 'Ошибка обработки', job.id);
    } finally { busy = false; setImmediate(() => void run()); }
  }
  setImmediate(() => void run());
  const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> => {
    if (path !== '/api/queue' && !path.startsWith('/api/queue/')) return false;
    if (req.method === 'GET' && path === '/api/queue') { send(res, 200, list()); return true; }
    const match = path.match(/^\/api\/queue\/([0-9a-f-]+)(\/move)?$/);
    if (req.method === 'DELETE' && match && !match[2]) {
      const changed = db.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ? AND status = 'waiting'").run(match[1]);
      send(res, changed.changes ? 200 : 409, changed.changes ? { ok: true } : { error: 'Можно отменить только ожидающее задание' }); return true;
    }
    if (req.method === 'POST' && (path === '/api/queue' || (match && match[2]))) {
      let body: { videoId?: unknown; beforeId?: unknown; confirmReplace?: unknown; chapters?: unknown };
      try { let text = ''; for await (const chunk of req) { text += chunk; if (text.length > 4096) throw new Error(); } body = JSON.parse(text); if (!body || typeof body !== 'object') throw new Error(); }
      catch { send(res, 400, { error: 'Некорректный запрос' }); return true; }
      if (path === '/api/queue') {
        if (typeof body.videoId !== 'string' || !db.prepare('SELECT id FROM videos WHERE id = ?').get(body.videoId)) { send(res, 404, { error: 'Видео не найдено' }); return true; }
        if (db.prepare("SELECT id FROM jobs WHERE video_id = ? AND status IN ('waiting', 'running')").get(body.videoId)) { send(res, 409, { error: 'Видео уже в очереди' }); return true; }
        if (body.chapters !== undefined && typeof body.chapters !== 'boolean') { send(res, 400, { error: 'Некорректный выбор глав' }); return true; }
        const results = join(dataDir, 'results', body.videoId);
        if (existsSync(results)) {
          if (body.confirmReplace !== true) { send(res, 409, { error: 'Подтвердите удаление всех старых результатов' }); return true; }
          try { rmSync(results, { recursive: true, force: true }); } catch { send(res, 500, { error: 'Не удалось удалить старые результаты' }); return true; }
        }
        const id = randomUUID();
        db.prepare("INSERT INTO jobs (id, video_id, status, position, chapters) VALUES (?, ?, 'waiting', (SELECT COALESCE(MAX(position), 0) + 1 FROM jobs), ?)").run(id, body.videoId, body.chapters ? 1 : 0);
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

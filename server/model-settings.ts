import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';

type Model = 'whisper' | 'llama';
type Setting = { url: string; key: string };
const models: Model[] = ['whisper', 'llama'];
const dataDir = process.env.DATA_DIR || join(process.cwd(), 'data');
mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(join(dataDir, 'settings.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS model_settings (model TEXT PRIMARY KEY, url TEXT NOT NULL, key TEXT NOT NULL)');

export function readSettings(): Record<Model, Setting> {
  const result: Record<Model, Setting> = { whisper: { url: '', key: '' }, llama: { url: '', key: '' } };
  for (const row of db.prepare('SELECT model, url, key FROM model_settings').all()) {
    if (row.model === 'whisper' || row.model === 'llama') result[row.model] = { url: String(row.url), key: String(row.key) };
  }
  return result;
}
function publicSettings(settings: Record<Model, Setting>) {
  return Object.fromEntries(models.map(model => [model, { url: settings[model].url, hasKey: !!settings[model].key }]));
}
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}
export async function handleModelStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  const settings = readSettings();
  const results = await Promise.all(models.map(async model => {
    const { url, key } = settings[model];
    if (!url) return 'unconfigured';
    try {
      const response = await fetch(`${url.replace(/\/$/, '')}/health`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(3000), redirect: 'error'
      });
      return response.ok ? 'available' : 'unavailable';
    } catch { return 'unavailable'; }
  }));
  send(res, 200, Object.fromEntries(models.map((model, index) => [model, results[index]])));
}
export async function handleModelSettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'GET') { send(res, 200, publicSettings(readSettings())); return; }
  if (req.method !== 'PUT') { res.writeHead(405).end(); return; }
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) throw new Error('Request too large');
    }
    const input: unknown = JSON.parse(body);
    if (!input || typeof input !== 'object') throw new Error('Invalid settings');
    const settings = readSettings();
    for (const model of models) {
      const value = (input as Record<string, unknown>)[model];
      if (!value || typeof value !== 'object') throw new Error('Invalid settings');
      const { url, key } = value as Record<string, unknown>;
      if (typeof url !== 'string' || (key !== undefined && typeof key !== 'string')) throw new Error('Invalid settings');
      if (url) {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid URL');
      }
      settings[model] = { url, key: key === undefined ? settings[model].key : key as string };
    }
    const save = db.prepare('INSERT INTO model_settings (model, url, key) VALUES (?, ?, ?) ON CONFLICT(model) DO UPDATE SET url=excluded.url, key=excluded.key');
    db.exec('BEGIN');
    try { for (const model of models) save.run(model, settings[model].url, settings[model].key); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    send(res, 200, publicSettings(settings));
  } catch { send(res, 400, { error: 'Invalid model settings' }); }
}

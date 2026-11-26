import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSettings } from './model-settings.js';

const chunkLength = 12000;
type Cue = { start: number; end: number; text: string };
type Chapter = { start: number; title: string };

function milliseconds(value: string): number {
  const match = /^(\d+):(\d\d):(\d\d)\.(\d{3})$/.exec(value);
  if (!match) throw new Error('Некорректные временные отметки субтитров');
  return Number(match[1]) * 3600000 + Number(match[2]) * 60000 + Number(match[3]) * 1000 + Number(match[4]);
}
function timestamp(ms: number): string {
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export async function createChapters(dataDir: string, videoId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { url, key } = readSettings().llama;
  if (!url) throw new Error('Сервер llama.cpp не подключён');
  const results = join(dataDir, 'results', videoId);
  const vtt = await readFile(join(results, 'subtitles.vtt'), 'utf8');
  const cues: Cue[] = vtt.slice('WEBVTT\n\n'.length).trim().split(/\n\n+/).filter(Boolean).map(block => {
    const [timing, ...lines] = block.split('\n');
    const parts = timing.split(' --> ');
    if (parts.length !== 2 || !lines.length) throw new Error('Некорректные субтитры');
    return { start: milliseconds(parts[0]), end: milliseconds(parts[1]), text: lines.join('\n') };
  });
  if (!cues.length) throw new Error('Нет текста субтитров для создания глав');
  const chunks: Cue[][] = [];
  for (const cue of cues) {
    // A single unusually long cue is split without losing its original timestamps.
    for (let offset = 0; offset < cue.text.length; offset += chunkLength) {
      const piece = { ...cue, text: cue.text.slice(offset, offset + chunkLength) };
      const current = chunks[chunks.length - 1];
      if (!current || current.reduce((size, item) => size + item.text.length + 40, 0) + piece.text.length + 40 > chunkLength) chunks.push([piece]);
      else current.push(piece);
    }
  }
  const chapters: Chapter[] = [];
  for (const chunk of chunks) {
    signal.throwIfAborted();
    const transcript = chunk.map(cue => `${timestamp(cue.start)} --> ${timestamp(cue.end)}\n${cue.text}`).join('\n\n');
    let response: Response;
    try {
      response = await fetch(`${url.replace(/\/$/, '')}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ messages: [{ role: 'system', content: 'Create video chapters from the timestamped transcript. Use the language of the speech, do not translate. Decide the number of chapters yourself. Return only JSON: {"chapters":[{"start":0,"title":"..."}]}, where start is the chapter start time in seconds in the original video.' }, { role: 'user', content: transcript }], temperature: 0 }), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]) });
    } catch { throw new Error('Сервер llama.cpp недоступен'); }
    if (!response.ok) throw new Error(`Ошибка llama.cpp: HTTP ${response.status}`);
    try {
      const data = await response.json() as { choices: { message: { content: string } }[] };
      const parsed = JSON.parse(data.choices[0].message.content) as { chapters: unknown };
      if (!Array.isArray(parsed.chapters) || !parsed.chapters.length) throw new Error();
      for (const item of parsed.chapters) {
        if (typeof item.start !== 'number' || !Number.isFinite(item.start) || item.start < 0 || typeof item.title !== 'string' || !item.title.trim() || /[\r\n]/.test(item.title)) throw new Error();
        const start = Math.round(item.start * 1000);
        if (start < chunk[0].start || start > chunk[chunk.length - 1].end || start >= cues[cues.length - 1].end || (chapters.length && start <= chapters[chapters.length - 1].start)) throw new Error();
        chapters.push({ start, title: item.title.trim() });
      }
    } catch { throw new Error('Некорректный ответ llama.cpp'); }
  }
  const finalEnd = cues[cues.length - 1].end;
  const escape = (title: string) => title.replace(/[\\=;#]/g, '\\$&');
  const metadata = `;FFMETADATA1\n${chapters.map((chapter, i) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${chapter.start}\nEND=${chapters[i + 1]?.start ?? finalEnd}\ntitle=${escape(chapter.title)}\n`).join('')}`;
  const chapterVtt = `WEBVTT\n\n${chapters.map((chapter, i) => `${timestamp(chapter.start)} --> ${timestamp(chapters[i + 1]?.start ?? finalEnd)}\n${chapter.title}\n`).join('\n')}`;
  const temp = await mkdtemp(join(results, '.chapters-'));
  try {
    await writeFile(join(temp, 'chapters.ffmetadata'), metadata);
    await writeFile(join(temp, 'chapters.vtt'), chapterVtt);
    signal.throwIfAborted();
    await rename(temp, join(results, 'chapters'));
    if (signal.aborted) { await rm(join(results, 'chapters'), { recursive: true, force: true }); signal.throwIfAborted(); }
  }
  finally { await rm(temp, { recursive: true, force: true }); }
}

import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rename, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readSettings } from './model-settings.js';

const chunkSeconds = 600;
type Cue = { start: number; end: number; text: string };

function timestamp(ms: number, separator: string): string {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(ms % 1000).padStart(3, '0')}`;
}

export async function createSubtitles(dataDir: string, videoId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { url, key } = readSettings().whisper;
  if (!url) throw new Error('Сервер whisper.cpp не подключён');
  const results = join(dataDir, 'results');
  await mkdir(results, { recursive: true });
  const temp = await mkdtemp(join(results, '.subtitles-'));
  try {
    await new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-i', join(dataDir, 'sources', videoId), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-af', 'aresample=16000:async=1:first_pts=0,asetnsamples=n=16000:p=0,asetpts=N/SR/TB', '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', String(chunkSeconds), '-reset_timestamps', '1', join(temp, 'audio-%06d.wav')], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      ffmpeg.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4096); });
      const abort = () => ffmpeg.kill();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      ffmpeg.once('error', () => reject(new Error('Не удалось запустить FFmpeg для извлечения звука')));
      ffmpeg.once('close', code => {
        signal.removeEventListener('abort', abort);
        if (code === 0 && !signal.aborted) resolve();
        else reject(new Error(/no space left on device|disk quota exceeded/i.test(stderr) ? 'Недостаточно места для обработки' : 'Не удалось извлечь первую аудиодорожку'));
      });
    });
    const files = (await readdir(temp)).filter(name => /^audio-\d{6}\.wav$/.test(name)).sort();
    if (!files.length) throw new Error('Не удалось извлечь первую аудиодорожку');
    const cues: Cue[] = [];
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(await readFile(join(temp, file)))], { type: 'audio/wav' }), file);
      form.append('response_format', 'verbose_json');
      form.append('language', 'auto');
      let response: Response;
      try { response = await fetch(`${url.replace(/\/$/, '')}/inference`, { method: 'POST', headers: key ? { Authorization: `Bearer ${key}` } : {}, body: form, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]) }); }
      catch { throw new Error('Сервер whisper.cpp недоступен'); }
      if (!response.ok) throw new Error(`Ошибка whisper.cpp: HTTP ${response.status}`);
      let data: { segments?: unknown };
      try { data = await response.json() as typeof data; } catch { throw new Error('Некорректный ответ whisper.cpp'); }
      if (!Array.isArray(data.segments)) throw new Error('Некорректный ответ whisper.cpp');
      for (const item of data.segments) {
        const from = item?.start; const to = item?.end;
        if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from || typeof item.text !== 'string') throw new Error('Некорректные временные отметки whisper.cpp');
        const text = item.text.trim();
        if (text) cues.push({ start: index * chunkSeconds * 1000 + Math.round(from * 1000), end: index * chunkSeconds * 1000 + Math.round(to * 1000), text });
      }
    }
    const srt = cues.map((cue, i) => `${i + 1}\n${timestamp(cue.start, ',')} --> ${timestamp(cue.end, ',')}\n${cue.text}\n`).join('\n');
    const vtt = `WEBVTT\n\n${cues.map(cue => `${timestamp(cue.start, '.')} --> ${timestamp(cue.end, '.')}\n${cue.text}\n`).join('\n')}`;
    await writeFile(join(temp, 'subtitles.srt'), srt);
    await writeFile(join(temp, 'subtitles.vtt'), vtt);
    for (const file of files) await rm(join(temp, file));
    signal.throwIfAborted();
    await rename(temp, join(results, videoId));
    if (signal.aborted) { await rm(join(results, videoId), { recursive: true, force: true }); signal.throwIfAborted(); }
  } finally { await rm(temp, { recursive: true, force: true }); }
}

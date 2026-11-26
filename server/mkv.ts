import { spawn } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function createMkv(dataDir: string, videoId: string, chaptersFile: string | undefined, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const results = join(dataDir, 'results', videoId);
  const temp = join(results, 'video.mkv.part');
  try {
    const args = ['-v', 'error', '-xerror', '-i', join(dataDir, 'sources', videoId), '-i', join(results, 'subtitles.srt')];
    if (chaptersFile) args.push('-f', 'ffmetadata', '-i', chaptersFile);
    args.push('-map', '0:v', '-map', '0:a?', '-map', '1:s:0', '-map_metadata:g', '-1', '-map_chapters', chaptersFile ? '2' : '-1', '-c', 'copy', '-c:s', 'srt', '-f', 'matroska', '-y', temp);
    await new Promise<void>((resolve, reject) => {
      const ffmpeg = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      ffmpeg.stderr.on('data', chunk => { error = (error + String(chunk)).slice(-4096); });
      const abort = () => ffmpeg.kill();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      ffmpeg.once('error', () => reject(new Error('Не удалось запустить FFmpeg для создания MKV')));
      ffmpeg.once('close', code => {
        signal.removeEventListener('abort', abort);
        if (code === 0 && !signal.aborted) resolve();
        else reject(new Error(`Не удалось создать MKV: ${error.trim() || 'ошибка FFmpeg'}`));
      });
    });
    signal.throwIfAborted();
    await rename(temp, join(results, 'video.mkv'));
    if (signal.aborted) { await rm(join(results, 'video.mkv'), { force: true }); signal.throwIfAborted(); }
  } finally { await rm(temp, { force: true }); }
}

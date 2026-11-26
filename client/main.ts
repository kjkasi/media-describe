import 'zone.js';
import '@angular/compiler';
import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { CommonModule } from '@angular/common';

interface Video { id: string; name: string; subtitles: boolean; chapters: boolean; mkv: boolean; }
interface Job { id: string; videoId: string; name: string; status: string; stage: string | null; error: string | null; }
@Component({
  selector: 'app-root', standalone: true, imports: [CommonModule],
  template: `
    <main>
      <h1>Библиотека видео</h1>
      <form *ngIf="!authenticated" (submit)="login(key.value, $event)">
        <label for="key">Ключ доступа</label>
        <input id="key" #key type="password" required autocomplete="current-password">
        <button type="submit">Войти</button>
      </form>
      <section *ngIf="authenticated">
        <form (submit)="upload(file, $event)">
          <label for="video">Исходное видео</label>
          <input id="video" #file type="file" required>
          <button type="submit" [disabled]="uploading">Загрузить</button>
        </form>
        <p *ngIf="uploading">Загрузка и проверка видео…</p>
        <p *ngIf="!videos.length">Библиотека пуста</p>
        <ul><li *ngFor="let video of videos">{{ video.name }} <button type="button" (click)="download(video)">Скачать</button> <label><input #chapters type="checkbox"> Создать главы</label> <label><input #createMkv type="checkbox"> Создать MKV</label> <button type="button" (click)="enqueue(video, chapters.checked, createMkv.checked)">В очередь</button> <button type="button" (click)="deleteVideo(video)">Удалить видео</button> <ng-container *ngIf="video.subtitles"><button type="button" (click)="downloadSubtitles(video, 'srt')">Скачать SRT</button> <button type="button" (click)="downloadSubtitles(video, 'vtt')">Скачать VTT</button></ng-container> <ng-container *ngIf="video.chapters"><button type="button" (click)="downloadChapters(video, 'ffmetadata')">Скачать главы ffmetadata</button> <button type="button" (click)="downloadChapters(video, 'vtt')">Скачать главы VTT</button></ng-container><button *ngIf="video.mkv" type="button" (click)="downloadMkv(video)">Скачать MKV</button></li></ul>
        <h2>Очередь обработки</h2>
        <p *ngIf="!jobs.length">Очередь пуста</p>
        <ol><li *ngFor="let job of jobs">{{ job.name }} — {{ jobStatus(job) }} <span *ngIf="job.error">{{ job.error }}</span>
          <ng-container *ngIf="job.status === 'waiting'">
            <button type="button" (click)="move(job, -1)" [disabled]="!canMove(job, -1)">Выше</button>
            <button type="button" (click)="move(job, 1)" [disabled]="!canMove(job, 1)">Ниже</button>
          </ng-container>
          <button type="button" *ngIf="job.status === 'waiting' || job.status === 'running'" (click)="cancel(job)">Отменить</button>
        </li></ol>
      </section>
      <p role="alert" *ngIf="error">{{ error }}</p>
      <div *ngIf="authenticated">
        <h2>Серверы моделей</h2>
        <form (submit)="saveSettings(whisperUrl.value, whisperKey.value, whisperClear.checked, llamaUrl.value, llamaKey.value, llamaClear.checked, $event)">
          <label for="whisper-url">Адрес whisper.cpp</label>
          <input id="whisper-url" #whisperUrl type="url" [value]="settings.whisper.url">
          <label for="whisper-key">Ключ whisper.cpp</label>
          <input id="whisper-key" #whisperKey type="password" autocomplete="new-password">
          <p *ngIf="settings.whisper.hasKey">Ключ whisper.cpp сохранён</p>
          <label><input #whisperClear type="checkbox"> Удалить ключ whisper.cpp</label>
          <p>whisper.cpp: {{ statusText(status.whisper) }}</p>
          <label for="llama-url">Адрес llama.cpp</label>
          <input id="llama-url" #llamaUrl type="url" [value]="settings.llama.url">
          <label for="llama-key">Ключ llama.cpp</label>
          <input id="llama-key" #llamaKey type="password" autocomplete="new-password">
          <p *ngIf="settings.llama.hasKey">Ключ llama.cpp сохранён</p>
          <label><input #llamaClear type="checkbox"> Удалить ключ llama.cpp</label>
          <p>llama.cpp: {{ statusText(status.llama) }}</p>
          <button type="submit">Сохранить настройки</button>
          <button type="button" (click)="loadStatus()">Проверить доступность</button>
          <p role="alert" *ngIf="settingsError">{{ settingsError }}</p>
        </form>
      </div>
    </main>
  `,
  styles: [`main { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font-family: sans-serif; }
    label, input { display: block; margin-bottom: .75rem; } button { padding: .4rem 1rem; }`]
})
class AppComponent {
  authenticated = false; uploading = false; error = ''; videos: Video[] = []; jobs: Job[] = [];
  settingsError = '';
  settings = { whisper: { url: '', hasKey: false }, llama: { url: '', hasKey: false } };
  status = { whisper: 'unconfigured', llama: 'unconfigured' };
  private readonly changeDetector = inject(ChangeDetectorRef);
  private key = '';
  constructor() { const key = localStorage.getItem('accessKey'); if (key) void this.authenticate(key); setInterval(() => { if (this.authenticated) void this.refreshShared(); }, 2000); }
  login(key: string, event: Event) { event.preventDefault(); void this.authenticate(key); }
  async authenticate(key: string) {
    try {
      const response = await fetch('/api/videos', { headers: { Authorization: `Bearer ${key}` } });
      if (response.status === 401) { localStorage.removeItem('accessKey'); this.authenticated = false; this.error = 'Недействительный ключ'; }
      else if (!response.ok) this.error = 'Не удалось подключиться к серверу';
      else { this.videos = await response.json(); this.key = key; localStorage.setItem('accessKey', key); this.error = ''; this.authenticated = true; await this.refreshShared(); await this.loadSettings(); }
    } catch { this.error = 'Не удалось подключиться к серверу'; }
    this.changeDetector.detectChanges();
  }
  async upload(input: HTMLInputElement, event: Event) {
    event.preventDefault(); const file = input.files?.[0]; if (!file) return;
    this.uploading = true; this.error = '';
    try {
      const response = await fetch('/api/videos', { method: 'POST', headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file });
      if (!response.ok) { const body = await response.json(); this.error = body.error || 'Не удалось загрузить видео'; }
      else { this.videos = [...this.videos, await response.json()]; input.value = ''; }
    } catch { this.error = 'Загрузка прервана. Начните загрузку заново'; }
    this.uploading = false; this.changeDetector.detectChanges();
  }
  async refreshShared() {
    try {
      const [videos, queue] = await Promise.all([fetch('/api/videos', { headers: this.headers() }), fetch('/api/queue', { headers: this.headers() })]);
      if (!videos.ok || !queue.ok) throw new Error();
      this.videos = await videos.json(); this.jobs = await queue.json();
    } catch { this.error = 'Не удалось обновить очередь'; }
    this.changeDetector.detectChanges();
  }
  jobStatus(job: Job) { const stage = job.stage === 'subtitles' ? 'субтитры' : job.stage === 'chapters' ? 'главы' : job.stage === 'mkv' ? 'создание MKV' : 'обработка'; return ({ waiting: 'Ожидает', running: `Выполняется: ${stage}`, completed: 'Завершено', failed: `Ошибка: ${stage}`, cancelled: 'Отменено', interrupted: 'Прервано' } as Record<string, string>)[job.status] || job.status; }
  canMove(job: Job, direction: number) { const waiting = this.jobs.filter(item => item.status === 'waiting'); const index = waiting.findIndex(item => item.id === job.id); return index >= 0 && index + direction >= 0 && index + direction < waiting.length; }
  async queueAction(path: string, method: string, body?: object) {
    try {
      const response = await fetch(path, { method, headers: { ...this.headers(), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!response.ok) { const result = await response.json(); throw new Error(result.error); }
      this.error = ''; await this.refreshShared();
    } catch (err) { this.error = err instanceof Error ? err.message : 'Ошибка очереди'; this.changeDetector.detectChanges(); }
  }
  enqueue(video: Video, chapters: boolean, createMkv: boolean) {
    const reprocessing = video.subtitles || video.chapters || video.mkv || this.jobs.some(job => job.videoId === video.id);
    if (reprocessing && !window.confirm('Повторная обработка удалит все старые результаты. Продолжить?')) return;
    void this.queueAction('/api/queue', 'POST', { videoId: video.id, chapters, createMkv, ...(reprocessing ? { confirmReplace: true } : {}) });
  }
  deleteVideo(video: Video) {
    if (!window.confirm('Удалить исходное видео и все результаты? Активная обработка будет отменена.')) return;
    void this.queueAction(`/api/videos/${video.id}`, 'DELETE', { confirm: true });
  }
  cancel(job: Job) { void this.queueAction(`/api/queue/${job.id}`, 'DELETE'); }
  move(job: Job, direction: number) {
    const waiting = this.jobs.filter(item => item.status === 'waiting'); const index = waiting.findIndex(item => item.id === job.id); const other = waiting[index + direction];
    if (other) void this.queueAction(`/api/queue/${direction < 0 ? job.id : other.id}/move`, 'POST', { beforeId: direction < 0 ? other.id : job.id });
  }
  async download(video: Video) {
    try {
      const response = await fetch(`/api/videos/${video.id}/source`, { headers: { Authorization: `Bearer ${this.key}` } });
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = video.name; link.click(); URL.revokeObjectURL(url);
    } catch { this.error = 'Не удалось скачать видео'; this.changeDetector.detectChanges(); }
  }
  async downloadMkv(video: Video) {
    try {
      const response = await fetch(`/api/videos/${video.id}/video.mkv`, { headers: this.headers() });
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = 'video.mkv'; link.click(); URL.revokeObjectURL(url);
    } catch { this.error = 'Не удалось скачать MKV'; this.changeDetector.detectChanges(); }
  }
  async downloadSubtitles(video: Video, format: 'srt' | 'vtt') {
    try {
      const response = await fetch(`/api/videos/${video.id}/subtitles.${format}`, { headers: this.headers() });
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = `subtitles.${format}`; link.click(); URL.revokeObjectURL(url);
    } catch { this.error = 'Не удалось скачать субтитры'; this.changeDetector.detectChanges(); }
  }
  async downloadChapters(video: Video, format: 'ffmetadata' | 'vtt') {
    try {
      const response = await fetch(`/api/videos/${video.id}/chapters.${format}`, { headers: this.headers() });
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = `chapters.${format}`; link.click(); URL.revokeObjectURL(url);
    } catch { this.error = 'Не удалось скачать главы'; this.changeDetector.detectChanges(); }
  }
  private headers() { return { Authorization: `Bearer ${localStorage.getItem('accessKey')}` }; }
  statusText(status: string) { return ({ available: 'доступен', unavailable: 'недоступен', unconfigured: 'не настроен' } as Record<string, string>)[status] || 'проверяется'; }
  async loadSettings() {
    try {
      const response = await fetch('/api/model-settings', { headers: this.headers() });
      if (!response.ok) throw new Error();
      this.settings = await response.json();
      await this.loadStatus();
    } catch { this.settingsError = 'Не удалось загрузить настройки'; }
    this.changeDetector.detectChanges();
  }
  async loadStatus() {
    try {
      const response = await fetch('/api/model-settings/status', { headers: this.headers() });
      if (!response.ok) throw new Error();
      this.status = await response.json();
    } catch { this.settingsError = 'Не удалось проверить доступность'; }
    this.changeDetector.detectChanges();
  }
  async saveSettings(whisperUrl: string, whisperKey: string, whisperClear: boolean, llamaUrl: string, llamaKey: string, llamaClear: boolean, event: Event) {
    event.preventDefault();
    const setting = (url: string, key: string, clear: boolean) => ({ url, ...(clear ? { key: '' } : key ? { key } : {}) });
    try {
      const response = await fetch('/api/model-settings', { method: 'PUT', headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ whisper: setting(whisperUrl, whisperKey, whisperClear), llama: setting(llamaUrl, llamaKey, llamaClear) }) });
      if (!response.ok) throw new Error();
      this.settings = await response.json();
      (event.target as HTMLFormElement).reset();
      this.settingsError = '';
      await this.loadStatus();
    } catch { this.settingsError = 'Не удалось сохранить настройки'; }
    this.changeDetector.detectChanges();
  }
}
bootstrapApplication(AppComponent).catch(console.error);

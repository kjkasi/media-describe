import 'zone.js';
import '@angular/compiler';
import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { CommonModule } from '@angular/common';

interface Video { id: string; name: string; }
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
        <ul><li *ngFor="let video of videos">{{ video.name }} <button type="button" (click)="download(video)">Скачать</button></li></ul>
      </section>
      <p role="alert" *ngIf="error">{{ error }}</p>
    </main>
  `,
  styles: [`main { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font-family: sans-serif; }
    label, input { display: block; margin-bottom: .75rem; } button { padding: .4rem 1rem; }`]
})
class AppComponent {
  authenticated = false; uploading = false; error = ''; videos: Video[] = [];
  private readonly changeDetector = inject(ChangeDetectorRef);
  private key = '';
  constructor() { const key = localStorage.getItem('accessKey'); if (key) void this.authenticate(key); }
  login(key: string, event: Event) { event.preventDefault(); void this.authenticate(key); }
  async authenticate(key: string) {
    try {
      const response = await fetch('/api/videos', { headers: { Authorization: `Bearer ${key}` } });
      if (response.status === 401) { localStorage.removeItem('accessKey'); this.authenticated = false; this.error = 'Недействительный ключ'; }
      else if (!response.ok) this.error = 'Не удалось подключиться к серверу';
      else { this.videos = await response.json(); this.key = key; localStorage.setItem('accessKey', key); this.error = ''; this.authenticated = true; }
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
  async download(video: Video) {
    try {
      const response = await fetch(`/api/videos/${video.id}/source`, { headers: { Authorization: `Bearer ${this.key}` } });
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url; link.download = video.name; link.click(); URL.revokeObjectURL(url);
    } catch { this.error = 'Не удалось скачать видео'; this.changeDetector.detectChanges(); }
  }
}
bootstrapApplication(AppComponent).catch(console.error);

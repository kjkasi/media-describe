import 'zone.js';
import '@angular/compiler';
import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { CommonModule } from '@angular/common';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule],
  template: `
    <main>
      <h1>Библиотека видео</h1>
      <form *ngIf="!authenticated" (submit)="login(key.value, $event)">
        <label for="key">Ключ доступа</label>
        <input id="key" #key type="password" required autocomplete="current-password">
        <button type="submit">Войти</button>
        <p role="alert" *ngIf="error">{{ error }}</p>
      </form>
      <div *ngIf="authenticated">
        <p>Библиотека пуста</p>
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
  authenticated = false;
  error = '';
  settingsError = '';
  settings = { whisper: { url: '', hasKey: false }, llama: { url: '', hasKey: false } };
  status = { whisper: 'unconfigured', llama: 'unconfigured' };
  private readonly changeDetector = inject(ChangeDetectorRef);
  constructor() {
    const key = localStorage.getItem('accessKey');
    if (key) void this.authenticate(key);
  }
  login(key: string, event: Event) { event.preventDefault(); void this.authenticate(key); }
  async authenticate(key: string) {
    try {
      const response = await fetch('/api/videos', { headers: { Authorization: `Bearer ${key}` } });
      if (response.status === 401) {
        localStorage.removeItem('accessKey');
        this.authenticated = false;
        this.error = 'Недействительный ключ';
      } else if (!response.ok) {
        this.error = 'Не удалось подключиться к серверу';
      } else {
        localStorage.setItem('accessKey', key);
        this.error = '';
        this.authenticated = true;
        await this.loadSettings();
      }
    } catch { this.error = 'Не удалось подключиться к серверу'; }
    this.changeDetector.detectChanges();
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

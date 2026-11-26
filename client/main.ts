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
      <p *ngIf="authenticated">Библиотека пуста</p>
    </main>
  `,
  styles: [`main { max-width: 48rem; margin: 3rem auto; padding: 0 1rem; font-family: sans-serif; }
    label, input { display: block; margin-bottom: .75rem; } button { padding: .4rem 1rem; }`]
})
class AppComponent {
  authenticated = false;
  error = '';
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
      }
    } catch { this.error = 'Не удалось подключиться к серверу'; }
    this.changeDetector.detectChanges();
  }
}
bootstrapApplication(AppComponent).catch(console.error);

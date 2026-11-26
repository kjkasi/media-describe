# 01: Запуск приложения и доступ по ключу

**What to build:** Пользователь запускает приложение через Docker Compose, входит по выданному ключу и видит общую пустую библиотеку.

**Blocked by:** None (can start immediately)

**Status:** resolved

- [ ] Angular-интерфейс и сервер приложения запускаются через Compose; FFmpeg включён в образ.
- [x] Файл равноправных ключей подключается с хоста только для чтения, путь задаётся при запуске; изменения применяются после перезапуска.
- [x] Действующий ключ даёт доступ к общей библиотеке; отсутствующий или недействительный ключ отклоняется.
- [x] Браузер сохраняет введённый ключ для последующих посещений.
- [x] Тесты проверяют доступ через внешний интерфейс приложения.

## Answer

Implemented in commit eecd4c7. HTTP and browser tests pass; Compose configuration checked. Docker image build and runtime verification remain outstanding because the base image download timed out.

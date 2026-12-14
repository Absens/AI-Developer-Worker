# Быстрый запуск в Windows PowerShell

Включите Linux-контейнеры в Docker Desktop. Откройте PowerShell в каталоге с `Dockerfile` и обоими файлами Compose. Замените путь в примере на свой.

```powershell
Set-Location C:\work\AI-Developer-Worker
docker version
docker compose version
```

Для настройки через браузер используйте **Managed**. Для Yandex Tracker или существующего `.env` перейдите сразу к **env/fleet**. Оба варианта используют порт `9464` и одноимённые сервисы. Не запускайте их в одном проекте Compose. Codex CLI устанавливается в образ, вход на хосте не требуется.

## Managed с настройкой в браузере

### 1. Создайте файл установки

Только при первом запуске укажите адрес своего GitLab без пути и завершающего слеша. Следующая команда запускает генератор в Docker. Если уже есть `.env.managed`, используйте его.

```powershell
docker run --rm -v "$($PWD.Path):/workspace" -w /workspace node:22-bookworm-slim node scripts/init-managed-env.mjs https://gitlab.example.com
```

Проверьте права доступа к `.env.managed` в свойствах файла Windows. Ограничьте чтение файла и сохраните `SETTINGS_ENCRYPTION_KEY` в защищённом хранилище отдельно от резервной копии PostgreSQL. Не публикуйте содержимое файла и вывод `docker compose config` с секретами.

### 2. Подготовьте Codex и запустите воркер

После запуска `login --device-auth` завершите вход в браузере. Сессия сохранится в томе `managed-codex`. Если вы выбрали `CODEX_API_KEY` в `.env.managed`, команды `login` пропустите.

```powershell
docker compose --env-file .env.managed -f compose.managed.yaml config --quiet
docker compose --env-file .env.managed -f compose.managed.yaml build worker
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login status
```

```powershell
docker compose --env-file .env.managed -f compose.managed.yaml up -d worker
docker compose --env-file .env.managed -f compose.managed.yaml ps -a
docker compose --env-file .env.managed -f compose.managed.yaml logs --tail 50 worker
```

Откройте [настройки](http://127.0.0.1:9464/tasks/settings). Введите в форму входа `TASK_TRACKER_SYSTEM_TOKEN` из `.env.managed`. Не передавайте токен через URL или командную строку. Подключите GitLab, добавьте проект и нажмите **Проверить и включить**. Миграции БД применяются при старте. Репозиторий клонируется в Docker, зависимости проекта нужно подготовить отдельно. Подробности есть в [руководстве Managed](MANAGED_SETTINGS.md).

Для остановки используйте `docker compose --env-file .env.managed -f compose.managed.yaml stop worker`. Сохраняйте параметры `--env-file` и `-f` при повторном запуске.

## env/fleet с рабочей копией Windows

### 1. Настройте пути и доступы

Подготовьте отдельный клон проекта без локальных изменений и пустую папку для `HOST_CODEX_HOME`. Разрешите Docker Desktop доступ к обоим каталогам.

```powershell
if (-not (Test-Path -LiteralPath .env)) {
  Copy-Item -LiteralPath .env.example -Destination .env
}
New-Item -ItemType Directory -Path C:\work\codex-empty -Force
notepad.exe .env
```

В `.env` используйте абсолютные пути с прямыми слешами. Папку `.codex` из профиля Windows оставьте вне контейнера. При первом запуске воркер может скопировать из неё авторизацию хоста.

```env
HOST_CODEX_HOME=C:/work/codex-empty
TARGET_REPO_PATH=C:/work/my-target-repository
CODEX_SANDBOX=workspace-write
WORKER_RUN_ONCE=false
WORKER_PREFLIGHT_ONLY=false
```

Заполните `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_PROJECT_ID`, `BASE_BRANCH` и `WORKER_ID`. Для Yandex укажите `TRACKER_TOKEN`, `TRACKER_ORG_ID`, `TRACKER_DEFAULT_QUEUE` и проверьте `TRACKER_STATUS_MAP_FILE`. При переходе на `TASK_TRACKER_PROVIDER=internal` замените `LOCK_BACKEND=tracker` на `LOCK_BACKEND=none`. Порядок включения консоли и настройки [env/fleet описан отдельно](LOCAL_DOCKER_RUN.md).

Проверьте `TEST_COMMAND` и `LINT_COMMAND` для Linux. Зависимости, собранные в Windows, могут не работать в контейнере. Не используйте `danger-full-access` из шаблона для недоверенного кода. Перед запуском изолируйте процессы, файлы, сеть и секреты.

### 2. Проверьте конфигурацию

Проверка по умолчанию запускает тесты и линтер. Оставьте `TRACKER_PREFLIGHT_ISSUE_KEY` и `GITLAB_PREFLIGHT_SOURCE_BRANCH` пустыми, если не планируете запись тестового комментария и создание черновика MR. При ошибке любой команды устраните причину до перехода к следующему шагу.

Если вы задали `CODEX_API_KEY` в `.env`, пропустите обе команды `login`.

```powershell
docker compose config --quiet
docker compose build worker migrate
docker compose run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose run --rm --no-deps --entrypoint codex worker login status
docker compose run --rm migrate
docker compose run --rm --no-deps -e WORKER_PREFLIGHT_ONLY=true worker
```

### 3. Выполните один цикл

Для проверки выберите тестовую очередь. Воркер сможет изменить репозиторий, отправить ветку в GitLab и обновить задачи.

```powershell
docker compose run --rm --no-deps -e WORKER_RUN_ONCE=true worker
```

Для постоянной работы сначала замените в локальном `compose.yaml` публикацию порта `"9464:9464"` на `"127.0.0.1:9464:9464"` или уберите `ports`, если сервер не нужен. Оставьте `WORKER_RUN_ONCE=false` и `WORKER_PREFLIGHT_ONLY=false` в `.env`. Сервис с политикой `unless-stopped` автоматически перезапускает завершившийся процесс.

```powershell
docker compose up -d worker
docker compose logs --tail 50 worker
```

Для остановки используйте `docker compose stop worker`. В обоих режимах избегайте `down -v`, чтобы сохранить тома с БД и сессией Codex. При ошибке `refresh_token_reused` следуйте [инструкции по повторному входу](CODEX_AUTH_TROUBLESHOOTING.md).

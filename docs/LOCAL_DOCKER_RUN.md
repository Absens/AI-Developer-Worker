# Локальный запуск в Docker

Выполняйте команды из корня репозитория в Bash. Для Windows есть [инструкция PowerShell](WINDOWS_POWERSHELL_QUICKSTART.md). Нужны Docker с Compose v2 и доступ к GitLab. [Образ](../Dockerfile) содержит Node.js 22, Codex CLI, Chromium, сервер и собранную Angular-консоль. Зависимости и инструменты **целевого проекта** подготовьте отдельно.

| Задача | Режим | Где хранятся проекты |
| --- | --- | --- |
| Подключить GitLab и настроить проекты в браузере | [Managed](../compose.managed.yaml) с внутренним трекером | В томе `managed-workspaces` |
| Использовать Yandex Tracker, синхронизацию с ним или существующие настройки `.env` / fleet | [env/fleet](../compose.yaml) | В рабочих копиях на хосте |

Выберите один режим. Оба файла используют имена сервисов `worker` и `postgres` и порт `9464`. Для разных установок задайте разные имена проектов Compose (`-p`) и порты. Сохраняйте одно имя проекта во всех командах установки, включая вход в Codex. Иначе Compose подключит другие тома.

Не публикуйте `.env`, `.env.managed`, `auth.json` или вывод `docker compose config` с подставленными секретами. Для проверки используйте `config --quiet`. Перед запуском чужого кода изолируйте файловую систему, процессы, сеть и секреты. [Фильтрация переменных](EXECUTION_ENVIRONMENT.md) и песочница Codex не ограничивают все действия команд проекта.

## Managed с настройкой в браузере

### 1. Создайте настройки установки

Для новой установки укажите HTTPS-адрес GitLab без пути и завершающего слеша. Можно перечислить несколько адресов через запятую. Запустите генератор с Node.js 22 или новее.

```bash
node scripts/init-managed-env.mjs https://gitlab.example.com
```

Если на хосте нет Node.js, выполните вместо этого из Bash на Linux или macOS команду в одноразовом контейнере.

```bash
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/workspace" -w /workspace node:22-bookworm-slim node scripts/init-managed-env.mjs https://gitlab.example.com
```

[Генератор](../scripts/init-managed-env.mjs) создаёт `.env.managed` с паролем PostgreSQL, токеном администратора и ключом шифрования. Существующий файл он не меняет. Ограничьте доступ к файлу. Сохраните резервную копию `SETTINGS_ENCRYPTION_KEY` отдельно от БД. Новый ключ не расшифрует сохранённые токены GitLab и Telegram.

### 2. Соберите образ и авторизуйте исполнителя

После запуска `login --device-auth` завершите вход в браузере. Сессия сохранится в томе `managed-codex`. Если используете [авторизацию по API-ключу](CODEX_AUTH_TROUBLESHOOTING.md), заполните `CODEX_API_KEY` в `.env.managed` и пропустите обе команды `login`.

```bash
docker compose --env-file .env.managed -f compose.managed.yaml config --quiet
docker compose --env-file .env.managed -f compose.managed.yaml build worker
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login status
```

### 3. Откройте консоль

```bash
docker compose --env-file .env.managed -f compose.managed.yaml up -d worker
docker compose --env-file .env.managed -f compose.managed.yaml ps -a
docker compose --env-file .env.managed -f compose.managed.yaml logs --tail 50 worker
```

Воркер применяет миграции PostgreSQL при старте. Отдельный сервис `migrate` отсутствует. Откройте [настройки](http://127.0.0.1:9464/tasks/settings) и введите `TASK_TRACKER_SYSTEM_TOKEN` из `.env.managed` в форму входа. Порт опубликован только на `127.0.0.1`. Автоматический перезапуск воркера отключён.

Подключите GitLab, добавьте проект, проверьте команды тестов и линтера и нажмите **Проверить и включить**. Дождитесь статуса **Применено**. Эта проверка не запускает команды проекта и не обращается к модели. Telegram, менеджер проектов и команда агентов настраиваются [в интерфейсе](MANAGED_SETTINGS.md). Не подключайте `WORKER_CONFIG_FILE` к Managed.

Чтобы остановить только воркер, выполните `docker compose --env-file .env.managed -f compose.managed.yaml stop worker`.

## env/fleet с рабочей копией на хосте

### 1. Настройте окружение

Подготовьте отдельный чистый клон целевого проекта. Воркер сможет менять файлы, переключать ветки и отправлять коммиты. Для первоначальной настройки создайте закрытый файл окружения и пустой каталог вне репозитория.

```bash
mkdir -p "$HOME/.local/share/ai-worker/codex-empty"
if [ ! -e .env ]; then
  (umask 077 && cp .env.example .env)
fi
```

Замените примеры путей в `.env` абсолютными путями хоста. Не указывайте личный `~/.codex`. При отсутствии `auth.json` в томе [скрипт запуска](../scripts/docker-entrypoint.sh) может скопировать всё содержимое `HOST_CODEX_HOME`, включая учётные данные.

```env
HOST_CODEX_HOME=/home/user/.local/share/ai-worker/codex-empty
TARGET_REPO_PATH=/home/user/work/target-repository
CODEX_SANDBOX=workspace-write
WORKER_RUN_ONCE=false
WORKER_PREFLIGHT_ONLY=false
```

В [шаблоне](../.env.example) для Codex задано `workspace-write`. [Изоляцию команд проекта](EXECUTION_ENVIRONMENT.md#изоляция-исполнителей) включайте отдельно. Compose задаёт `REPO_PATH=/workspace/project` и `CODEX_HOME=/codex-home` внутри контейнера.

- Задайте `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_PROJECT_ID`, `BASE_BRANCH` и `WORKER_ID`. Проверьте права на чтение, push и создание MR, имя и почту автора коммитов. Для HTTPS можно задать `GIT_REPOSITORY_URL` без пароля и отдельный `GIT_REPOSITORY_TOKEN`. По умолчанию Git использует `GITLAB_TOKEN`.
- Проверьте `TEST_COMMAND`, `LINT_COMMAND`, `MAX_FIX_ATTEMPTS` и дополнительные проверки. Команды выполняются в контейнере в целевом проекте.
- Для [нескольких репозиториев](FLEET_OPERATIONAL_RUNBOOK.md) укажите `WORKER_CONFIG_FILE`. Файл и все рабочие копии должны быть доступны по путям внутри контейнера. Штатный Compose монтирует один целевой клон.

**Yandex Tracker** выбран в шаблоне. Заполните `TRACKER_TOKEN`, `TRACKER_ORG_ID`, `TRACKER_ORG_HEADER`, `TRACKER_DEFAULT_QUEUE` и `TRACKER_TAG`. Сверьте `statuses` в `TRACKER_STATUS_MAP_FILE` с очередью. Поле `transition` помогает искать переход. Если меняете карту в `config/`, пересоберите образ.

**Для внутреннего трекера** без синхронизации с Yandex измените следующие значения в `.env`. Оставленный из шаблона `LOCK_BACKEND=tracker` несовместим с `internal`.

```env
TASK_TRACKER_PROVIDER=internal
TASK_TRACKER_STORAGE=postgres
TASK_INTAKE_MODE=standalone
YANDEX_SYNC_ENABLED=false
LOCK_BACKEND=none
```

### 2. Проверьте доступы и запустите один цикл

Если вы задали `CODEX_API_KEY` в `.env`, пропустите обе команды `login`.

```bash
docker compose config --quiet
docker compose build worker migrate
docker compose run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose run --rm --no-deps --entrypoint codex worker login status
docker compose run --rm migrate
```

Сессия сохраняется в томе `codex-home` этого проекта Compose. Команда `migrate` поднимает PostgreSQL и применяет [миграции](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md). В стандартном `compose.yaml` эта БД входит в зависимости воркера даже при выборе Yandex. Оба сервиса получают `TASK_TRACKER_DATABASE_URL` из Compose поверх `.env`. Учётные данные БД демонстрационные, порт БД на хост не опубликован.

Проверка окружения по умолчанию запускает тесты и линтер. Для пропуска задайте `PREFLIGHT_RUN_TARGET_COMMANDS=false`. Параметры `TRACKER_PREFLIGHT_ISSUE_KEY` и `GITLAB_PREFLIGHT_SOURCE_BRANCH` включают запись комментария в Yandex и проверку создания черновика MR. Оставьте их пустыми, если нет тестовой задачи или ветки.

```bash
docker compose run --rm --no-deps -e WORKER_PREFLIGHT_ONLY=true worker
```

Проверьте предупреждения и устраните ошибки. Для проверки в контейнере достаточно переданного флага. Команды `npm run preflight` и `npm run tracker:migrate` на хосте читают локальный `.env`, которого нет в образе.

Следующая команда выполняет **один реальный цикл** с возможной записью в GitLab и трекер. Выберите тестовую очередь. В режиме `run` порты сервиса по умолчанию не публикуются.

```bash
docker compose run --rm --no-deps -e WORKER_RUN_ONCE=true worker
```

### 3. Настройте доступ и постоянный запуск

До запуска через `up` замените `"9464:9464"` в локальном `compose.yaml` на `"127.0.0.1:9464:9464"`, чтобы не публиковать порт на всех интерфейсах хоста. Если HTTP-сервер не нужен, можно убрать секцию `ports`.

Для консоли внутреннего трекера включите `OBSERVABILITY_ENABLED=true`, `TASK_TRACKER_UI_ENABLED=true`, `OBSERVABILITY_HOST=0.0.0.0` и `TASK_TRACKER_HUMAN_AUTH_MODE=bearer`. В закрытом `.env` задайте разные случайные `TASK_TRACKER_SYSTEM_TOKEN` и `TASK_TRACKER_AGENT_TOKEN`. Оба обязательны для проверки при таком адресе прослушивания. Повторите проверку окружения. Для режима `trusted_proxy` нужен доверенный прокси с проверкой личности и фильтрацией входящих заголовков.

Убедитесь, что в `.env` остаются `WORKER_RUN_ONCE=false` и `WORKER_PREFLIGHT_ONLY=false`. Политика `restart: unless-stopped` в `compose.yaml` будет снова запускать завершившийся одноразовый процесс.

```bash
docker compose up -d worker
docker compose logs --tail 50 worker
```

Если вы включили консоль, откройте [страницу задач](http://127.0.0.1:9464/tasks) и введите системный токен в форму входа. Для остановки используйте `docker compose stop worker`. В обоих режимах `down -v` удаляет тома проекта, включая данные PostgreSQL. Для обычной остановки тома удалять не нужно.

См. также [параметры окружения](ENV_CONFIGURATION.md), [авторизацию Codex](CODEX_AUTH_TROUBLESHOOTING.md), [настройку Telegram](TELEGRAM_TASK_INTAKE.md) и [диагностику HTTP-сервера](OBSERVABILITY_RUNBOOK.md).

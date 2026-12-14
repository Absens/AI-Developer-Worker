# Авторизация Codex в Docker

Если воркер сообщает `Codex CLI is not authenticated` или `refresh_token_reused`, сначала определите способ входа и том, который использует именно этот воркер. Установка Codex и действующая сессия на хосте для Docker не требуются.

| Режим | Где находятся настройки | Где сохраняется вход |
| --- | --- | --- |
| Managed | `.env.managed` и `compose.managed.yaml` | `managed-codex:/codex-home` |
| env/fleet | `.env` и `compose.yaml` | `codex-home:/codex-home` |
| Прямой `docker run` | Параметры запуска контейнера | Том, смонтированный в `CODEX_HOME` |

Compose добавляет к имени тома префикс проекта. Используйте тот же каталог и параметр `-p`, с которым запускали установку. Том `codex-home`, созданный вручную, обычно отличается от тома `<проект>_codex-home`.

## Что проверяет воркер

- В env/fleet воркер проверяет авторизацию перед началом цикла задач. Автоматический вход в браузере не выполняется.
- В Managed интерфейс может открыться без авторизации Codex. При проверке проекта выполняются `codex --version` и, для сохранённой сессии, `codex login status`. На каждую команду отведено 15 секунд.
- При непустом `CODEX_API_KEY` [обычная проверка](../src/integrations/codex/auth.ts) и [проверка Managed](../src/domain/settings/executorReadiness.ts) пропускают `login status`. Эти проверки не обращаются к модели и не подтверждают действительность ключа, квоту или доступ к выбранной модели. Один `OPENAI_API_KEY` не отключает проверку сессии.

## Повторный вход через браузер

При `refresh_token_reused` клиент пытается обновить сессию уже использованным токеном. Это возможно, если хост и контейнер получили копии одного `auth.json`. Для каждой независимо работающей установки выделите отдельный доступный на запись `CODEX_HOME` и выполните вход заново.

1. Дождитесь завершения активной задачи. Остановите воркер и другие процессы, использующие тот же том. Не удаляйте том или `auth.json`. Команда `down -v` удалит и базу задач.
2. Если выбран вход через браузер, оставьте `CODEX_API_KEY` пустым. Для env/fleet задайте `HOST_CODEX_HOME` как абсолютный путь к пустой папке. Иначе при отсутствии `/codex-home/auth.json` [скрипт запуска](../scripts/docker-entrypoint.sh) может скопировать из `/host-codex` все файлы, включая настройки и авторизацию хоста.
3. Выберите один блок команд ниже. Для первого входа без старой сессии пропустите `logout`. Эта команда сбрасывает сохранённый вход. Если сессия была общей, на хосте тоже может потребоваться повторный вход. Не передавайте код устройства, ссылку входа или содержимое `auth.json` другим людям.

### Managed

```bash
docker compose --env-file .env.managed -f compose.managed.yaml stop worker
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker logout
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login status
```

После успешной проверки запустите `docker compose --env-file .env.managed -f compose.managed.yaml up -d worker` и повторите проверку проекта в [настройках](MANAGED_SETTINGS.md).

### env/fleet

```bash
docker compose stop worker
docker compose run --rm --no-deps --entrypoint codex worker logout
docker compose run --rm --no-deps --entrypoint codex worker login --device-auth
docker compose run --rm --no-deps --entrypoint codex worker login status
```

Параметр `--entrypoint codex` обходит копирование файлов с хоста. Параметр `--no-deps` позволяет проверить вход без запуска PostgreSQL и миграций. После успешного `login status` возобновите постоянную работу командой `docker compose up -d worker` или выполните [один цикл](LOCAL_DOCKER_RUN.md).

### Прямой запуск без Compose

Пример для образа `ai-developer-worker` и отдельного тома `codex-home`. Для действующей установки подставьте имя её образа и тома. При конфликте сессии сначала выполните первую команду с `logout` вместо `login --device-auth`. Запускайте воркер с тем же монтированием и `CODEX_HOME`.

```bash
docker run --rm -it --entrypoint codex -e CODEX_HOME=/codex-home -v codex-home:/codex-home ai-developer-worker login --device-auth
docker run --rm --entrypoint codex -e CODEX_HOME=/codex-home -v codex-home:/codex-home ai-developer-worker login status
```

## Если используется API-ключ

Для штатных файлов Compose задайте `CODEX_API_KEY` в закрытом `.env.managed` для Managed или `.env` для env/fleet. В Managed проверьте, что одноимённая переменная оболочки не подменяет значение из файла. После замены ключа пересоздайте контейнер командой `up -d worker` своего режима. Обычный `restart` не обновляет переменные окружения.

Если требуется сохранить ключ через CLI, проверьте поддержку `login --with-api-key` в установленной версии. В Bash при уже заданном через хранилище секретов `OPENAI_API_KEY` передайте его через стандартный ввод. Пример для выделенного тома env/fleet с остановленным воркером.

```bash
printenv OPENAI_API_KEY | docker compose run --rm --no-deps -T --entrypoint codex worker login --with-api-key
```

Не подставляйте ключ непосредственно в команду. Не публикуйте полный вывод `docker inspect`, `docker compose config`, переменные окружения или файлы сессии. Если авторизация успешна, но запросы завершаются по таймауту, проверьте [доступ к провайдеру и настройки CLI](CODEX_CLI_UPDATE_RUNBOOK.md).

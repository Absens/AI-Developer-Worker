# Обновление Codex CLI

В [Dockerfile](../Dockerfile) зафиксирован `CODEX_CLI_VERSION=0.167.0`. Образ устанавливает `@openai/codex` глобально при сборке. Изменение `.env` или обновление CLI на хосте не меняет версию в работающем контейнере.

Команды ниже выполняются в Bash из корня репозитория. Сохраните идентификатор предыдущего проверенного образа и соответствующую ревизию кода. Сверьте изменения авторизации, песочницы, профилей и формата событий в [релизах Codex](https://github.com/openai/codex/releases).

## 1. Соберите и проверьте образ

Подставьте точную версию кандидата. Для воспроизведения текущей сборки оставьте значение из примера.

```bash
version=0.167.0
image="ai-developer-worker:codex-$version"
docker build --build-arg CODEX_CLI_VERSION="$version" -t "$image" .
docker run --rm --entrypoint codex "$image" --version
docker run --rm --entrypoint npm "$image" run verify:codex-cli
```

Сверьте фактическую версию с `$version`. [Проверочный скрипт](../scripts/verify-codex-cli-contract.mjs) по умолчанию запускает `--version` и сверяет текст справки `exec`, `exec resume`, `exec review` и `login status`. Авторизация и запрос к модели для этой проверки не нужны. Скрипт не сравнивает номер версии с ожидаемым.

Проверьте также аргументы, которые скрипт не проверяет, в частности `login --device-auth`, `login --with-api-key`, `exec --output-schema` и используемые параметры ревью.

```bash
docker run --rm --entrypoint codex "$image" login --help
docker run --rm --entrypoint codex "$image" exec --help
docker run --rm --entrypoint codex "$image" exec review --help
```

Для отдельной проверки локального CLI выполните `CODEX_CONTRACT_LIVE=0 npm run verify:codex-cli`. Скрипт берёт из окружения `CODEX_CLI_COMMAND`, затем `CODEX_COMMAND`, по умолчанию `codex`. `CODEX_CLI_ARGS_JSON` задаёт массив аргументов перед командой. Файл `.env` скрипт сам не загружает. Аргументы `CODEX_EXEC_ARGS_JSON` добавляет [воркер](../src/integrations/codex/runner.ts) при выполнении `exec`. Не передавайте секреты в аргументах, они могут попасть в журнал.

## 2. Проверьте совместимость воркера

Прогоните тесты на хосте с Node.js 22 или новее. Тестовые файлы не копируются в образ.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

При изменении поведения CLI обновите [проверки флагов](../scripts/verify-codex-cli-contract.mjs) и [их тесты](../tests/codexCliContract.test.ts) вместе с затронутыми обработчиками. Проверьте следующие сценарии на изолированной тестовой установке.

| Сценарий | Критерий совместимости |
| --- | --- |
| [Вход](CODEX_AUTH_TROUBLESHOOTING.md) | Для сохранённой сессии `login status` завершается с кодом `0`. При `CODEX_API_KEY` воркер пропускает этот вызов. В Managed при включении проекта также проверяется `--version`. |
| Обычный запуск | `exec` принимает задание через stdin, `-C`, `--skip-git-repo-check`, `--sandbox`, `--model` и `--profile`. В stdout приходят JSONL-события, в `--output-last-message` записывается непустой результат. |
| Продолжение задачи | Событие `thread.started` содержит строку `thread_id`. Воркер передаёт её в `exec … resume`. И новый запуск, и продолжение поддерживают `--image`. |
| Лимиты и ошибки | В `turn.completed.usage` доступны `input_tokens`, `output_tokens` и при наличии `cached_input_tokens`. Воркер распознаёт ошибку CLI, таймаут и пустой ответ. |
| [Независимое ревью](../src/domain/independentReviewer.ts) | В новой сессии `exec` работают `--sandbox read-only` и `--output-schema`. Проверьте выбранную для агента модель. |
| Самопроверка в Yandex | `exec review` принимает параметры `--json`, `--output-last-message`, `--skip-git-repo-check`, `--ephemeral` и ввод через `-`. Базовая ветка и незакоммиченные изменения задаются в инструкции. Флаги `--base` и `--uncommitted` несовместимы друг с другом и с инструкцией. Проверьте также `--title`, `--model` и `--output-schema`, если они передаются. |

Если задан `CODEX_PROFILE`, проверьте, как целевая версия читает профиль из `CODEX_HOME` контейнера. Сначала испытайте конфигурацию в тестовом томе. Успешная проверка справки не гарантирует, что CLI примет комбинацию аргументов или загрузит настройки профиля.

## 3. При необходимости выполните реальный запрос

`CODEX_CONTRACT_LIVE=1` отправляет один запрос модели и может расходовать квоту. Используйте тестовую учётную запись и новый том. Не подключайте рабочий `CODEX_HOME`, каталог проекта или файлы установки. Выполняйте команды в той же оболочке, где задали `image`.

```bash
test_home="$(docker volume create)"
docker run --rm -it -v "$test_home:/codex-home" --entrypoint codex "$image" login --device-auth
docker run --rm -v "$test_home:/codex-home" --entrypoint codex "$image" login status
docker run --rm -v "$test_home:/codex-home" -e CODEX_CONTRACT_LIVE=1 --entrypoint npm "$image" run verify:codex-cli
```

Проверка запускает `exec` в режиме `read-only` во временном каталоге, разбирает JSONL, ищет событие `thread.started` и непустой файл ответа. Она не проверяет значение `thread_id`, точный текст ответа, продолжение сессии, учёт токенов или ревью. Не публикуйте необработанный вывод ошибок.

По завершении выйдите из тестовой сессии и удалите **только созданный для неё том**.

```bash
docker run --rm -v "$test_home:/codex-home" --entrypoint codex "$image" logout
docker volume rm "$test_home"
```

## 4. Выпуск и откат

После проверок обновите `ARG CODEX_CLI_VERSION` в [Dockerfile](../Dockerfile), пример выше и затронутые [настройки](ENV_CONFIGURATION.md). Пересоберите образ без переопределения версии и повторите статическую проверку. Тег тестового образа из первого шага не меняет конфигурацию Compose.

Дождитесь завершения активных задач. Для [обновления установки](LOCAL_DOCKER_RUN.md) выберите команду своего режима.

```bash
# Managed
docker compose --env-file .env.managed -f compose.managed.yaml up -d --build worker
docker compose --env-file .env.managed -f compose.managed.yaml exec -T worker codex --version
```

```bash
# env/fleet
docker compose up -d --build worker
docker compose exec -T worker codex --version
```

Проверьте состояние воркера и одну тестовую задачу. Если новая версия не проходит проверки, остановите выдачу задач и верните сохранённый совместимый образ или пересоберите предыдущую проверенную ревизию с её версией CLI. Сохраните прежние тома БД и Codex. Если релиз затрагивал схему PostgreSQL, сначала сверьте совместимость со [схемой БД](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md).

## Диагностика таймаутов

При `codex_timeouts_repeated` проверьте поддержку `doctor` и его флагов через справку установленной версии. Пример для работающего сервиса env/fleet. Для Managed добавьте `--env-file .env.managed -f compose.managed.yaml` после `docker compose`.

```bash
docker compose exec -T worker codex doctor --help
docker compose exec -T worker codex doctor --network-only --json
```

Сверьте результаты сетевых проверок HTTP и WebSocket. Команда через `docker compose exec` получает окружение контейнера. Воркер [фильтрует окружение](EXECUTION_ENVIRONMENT.md) дочернего процесса. Если сеть доступна при ручной проверке, убедитесь, что необходимые переменные прокси и TLS переданы контейнеру и разрешены через `WORKER_CODEX_ENV_ALLOWLIST`.

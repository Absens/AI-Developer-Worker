# Настройка окружения исполнителя

Сначала выберите, где хранить проекты. Параметры запуска читает [src/index.ts](../src/index.ts), значения и ограничения проверяют [src/config.ts](../src/config.ts) и [настройки HTTP-сервера](../src/observability/config.ts).

| Режим | Как включить | Где задать проекты |
| --- | --- | --- |
| Один репозиторий (env) | Оба переключателя ниже отсутствуют | Переменные процесса или [`.env`](../.env.example). Профиль называется `default`. |
| Несколько репозиториев (fleet) | `WORKER_CONFIG_FILE` указывает на YAML или JSON | Профили `repositories[]` в [файле конфигурации](FLEET_OPERATIONAL_RUNBOOK.md). |
| Управляемые проекты (managed) | Только точное `MANAGED_SETTINGS_ENABLED=true`, без `WORKER_CONFIG_FILE` | Администратор добавляет проекты в консоли. Реестр хранится в PostgreSQL. [Отдельная установка и ограничения](MANAGED_SETTINGS.md). |

В managed используйте [отдельный шаблон](../.env.managed.example) и генератор. Для Compose нужны `POSTGRES_PASSWORD`, `TASK_TRACKER_SYSTEM_TOKEN`, `SETTINGS_ENCRYPTION_KEY` и `SETTINGS_GITLAB_ORIGINS`. Манифест задаёт `SETTINGS_WORKSPACE_ROOT` и адрес БД. Для собственного доверенного прокси предусмотрен `SETTINGS_TRUSTED_PROXY_CONFIRMED`. Не переносите в эту установку весь `.env.example`.

Далее приведены значения по умолчанию для одного репозитория. Шаблон местами задаёт другие значения для Docker. Флаги записывайте как `true` или `false`, JSON-массивы — одной строкой. Путь внутри контейнера должен существовать именно в контейнере.

## Первый запуск

1. Установите Node.js 22 или новее, Git, Codex CLI и зависимости исполнителя (`npm ci`). Подготовьте отдельную рабочую копию доверенного репозитория с зависимостями проекта. Проверьте адреса Git перед передачей токена. Имя автора и коммитера можно проверить в этой копии командами `git var GIT_AUTHOR_IDENT` и `git var GIT_COMMITTER_IDENT`.
2. Создайте `.env` из [шаблона](../.env.example), только если файла ещё нет. В Unix подойдёт команда ниже. На Windows ограничьте доступ к файлу через ACL.
3. Заполните обязательные поля, выберите трекер, задайте авторизацию Codex. Для запуска на хосте проверьте `REPO_PATH`, `CODEX_HOME`, `MEMORY_DIR` и адрес PostgreSQL. Для начала явно установите `CODEX_SANDBOX=workspace-write` и `PREFLIGHT_RUN_TARGET_COMMANDS=false`. Оставьте оба параметра проверки записи пустыми.
4. Для внутреннего PostgreSQL-трекера проверьте адрес БД, сделайте резервную копию существующих данных и примените миграции командой `npm run tracker:migrate`. Затем выполните `npm run preflight`. После проверки команд и прав запустите `npm run dev` в изолированном окружении.

```bash
(umask 077 && set -C && cat .env.example > .env)
```

`npm run dev`, `npm run preflight` и `npm run tracker:migrate` читают `.env` из корня проекта. Уже выставленные переменные процесса имеют приоритет. `npm start` запускает собранный `dist/index.js` и ждёт готовое окружение. Не публикуйте `.env`, вывод `env` или развёрнутую конфигурацию Compose.

## Обязательные поля и GitLab

| Параметр | Как заполнить |
| --- | --- |
| `WORKER_ID` | Обязательный уникальный идентификатор исполнителя. |
| `MAX_FIX_ATTEMPTS` | Обязательное положительное целое, например `2`. |
| `GITLAB_URL` | Обязательный адрес сервера, например `https://gitlab.example.com`. Клиент добавляет `/api/v4`. |
| `GITLAB_PROJECT_ID` | Обязательный числовой ID либо исходный путь `group/project`. [Клиент GitLab](../src/integrations/gitlab/client.ts) сам кодирует путь. В managed допустим только числовой ID. |
| `GITLAB_TOKEN` | Обязательный токен GitLab API для чтения проекта, пользователя, MR и обсуждений, создания MR и ответов. Ограничьте доступ нужным проектом. |
| `GIT_REPOSITORY_TOKEN`, `GIT_REPOSITORY_USERNAME` | Для Git по HTTPS по умолчанию используются `GITLAB_TOKEN` и `oauth2`. Нужны чтение репозитория и отправка рабочих веток. При раздельных правах задайте отдельный токен Git. |
| `REPO_PATH`, `BASE_BRANCH` | Путь к рабочей копии по умолчанию `/workspace/project` и базовая ветка `main`. |
| `GIT_REMOTE_NAME`, `GIT_REPOSITORY_URL` | По умолчанию `origin`. Адрес без встроенного пароля можно задать явно. Оставьте `origin` доступным, синхронизация базовой ветки использует его напрямую. |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` | Задайте пару для служебной учётной записи, если Git в репозитории не настроен. |
| `GIT_COMMIT_NO_VERIFY` | По умолчанию `true`. Для commit и push передаётся `--no-verify`. Учитывайте это при настройке проверок. |

### Работа с несколькими репозиториями (fleet)

У каждого профиля должны быть уникальное имя `name`, путь `repoPath`, строковый `gitlabProjectId` и непустой список `queues`. Для `tags` по умолчанию используется `["ai_dev"]`. Задайте `worker.id` или `WORKER_ID`. По умолчанию `worker.maxFixAttempts=2`. Секреты подключайте по имени переменной через `gitlab.tokenEnv` и `tracker.tokenEnv`.

Приоритет зависит от поля. Например, `POLL_INTERVAL_MINUTES` и `MAX_FIX_ATTEMPTS` переопределяют файл, а `worker.id` и `codex.model` в файле имеют приоритет над окружением. Команды, ветка, `economyModel`, `tokenBudget`, `teamModeEnabled`, `agentProfiles`, визуальные проверки и [приёмка до слияния](FLEET_OPERATIONAL_RUNBOOK.md#приёмка-до-слияния) задаются в `repositories[]`. Общие переменные одиночного проекта их не заполняют.

## Выбор трекера

| Сценарий | Значения |
| --- | --- |
| Прямой Yandex Tracker по умолчанию | `TASK_TRACKER_PROVIDER=yandex`, `LOCK_BACKEND=tracker`. Нужны настройки Tracker ниже. |
| Внутренний трекер | `TASK_TRACKER_PROVIDER=internal`, `TASK_TRACKER_STORAGE=postgres`, `TASK_TRACKER_DATABASE_URL`, `TASK_INTAKE_MODE=standalone`, `YANDEX_SYNC_ENABLED=false`. Замените `LOCK_BACKEND=tracker` в шаблоне на `none` либо удалите эту строку. |
| Внутренний трекер с синхронизацией Yandex | Те же PostgreSQL и `LOCK_BACKEND=none`, дополнительно `YANDEX_SYNC_ENABLED=true` и `TASK_INTAKE_MODE=hybrid` либо `yandex_integration`. Нужны настройки Tracker. |

При отключённой синхронизации также допустимы режимы приёма `system_only` и `ai_proposed`. Для рабочего внутреннего трекера нужен URL с протоколом `postgres://` или `postgresql://`. Хост `postgres` из шаблона разрешается в сети Compose. Значение `TASK_TRACKER_STORAGE=memory` доступно с `NODE_ENV=test` либо `TASK_TRACKER_LOCAL_SMOKE=true`. Данные при остановке теряются, производственная проверка отклонит такое хранилище.

### Yandex Tracker

| Параметр | Значение и назначение |
| --- | --- |
| `TRACKER_TOKEN`, `TRACKER_ORG_ID` | Обязательные токен и идентификатор организации. Учётной записи нужны чтение, комментарии и переходы по статусам, для декомпозиции также создание и связывание задач. |
| `TRACKER_STATUS_MAP_FILE` | Обязательный путь к JSON. Адаптируйте [пример](../config/trackerStatusMap.example.json) к реальным статусам и переходам. |
| `TRACKER_ORG_HEADER`, `TRACKER_API_BASE_URL` | По умолчанию `X-Cloud-Org-ID` и `https://api.tracker.yandex.net/v3`. Альтернативный заголовок — `X-Org-ID`. |
| `TRACKER_DEFAULT_QUEUE`, `TRACKER_TAG` | По умолчанию `FRONTEND` и `ai_dev`. В одиночном режиме они также задают очередь и тег внутреннего профиля. |
| `TRACKER_IMAGE_CONTEXT_ENABLED` | По умолчанию `true`. Поддерживаемые изображения из вложений передаются в Codex. |
| `TRACKER_IMAGE_CONTEXT_MAX_COUNT`, `TRACKER_IMAGE_CONTEXT_MAX_BYTES` | До 5 изображений по 10 485 760 байт каждое. |
| `TRACKER_IMAGE_CONTEXT_TEMP_DIR` | Временный каталог ОС. Выберите каталог вне рабочей копии. |
| `TRACKER_PARENT_LINK_TYPE`, `TRACKER_BLOCKED_BY_LINK_TYPE` | По умолчанию `relates` и `is blocked by`. |

Карта должна содержать `open`, `in_progress`, `waiting_for_answer`, `review`, `failed` и `done`. В каждом значении задайте массив `statuses` для распознавания состояния. Необязательное поле `transition` подсказывает, какой из доступных переходов использовать.

### Внутренний PostgreSQL-трекер

| Параметр | Значение по умолчанию |
| --- | --- |
| `TASK_TRACKER_RETENTION_RAW_LOG_DAYS`, `TASK_TRACKER_RETENTION_ARTIFACT_DAYS` | По 30 дней для сырых журналов и обычных артефактов. |
| `TASK_TRACKER_RETENTION_FAILED_ARTIFACT_DAYS` | 90 дней для неудачных задач, не меньше общего срока хранения артефактов. |
| `TASK_TRACKER_RETENTION_HISTORY_DAYS` | 365 дней, это минимальное допустимое значение. |
| `TASK_TRACKER_CLEANUP_ENABLED`, `TASK_TRACKER_CLEANUP_INTERVAL_SECONDS` | `true`, 3600 секунд. Планировщик очистки подключён в env/fleet. |
| `TASK_TRACKER_METRICS_ENABLED`, `TASK_TRACKER_REDACTION_ENABLED` | Оба `true`. Сохраните маскирование чувствительных данных. |

[Резервирование, восстановление и обслуживание PostgreSQL](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md).

## Режим preflight

`npm run preflight` включает `WORKER_PREFLIGHT_ONLY=true`. Проверка не берёт задачу из очереди, но обращается к внешним системам. Подготовка Git может переписать адреса fetch и push на HTTPS и выполняет `git fetch --all --prune`.

| Параметр | Побочный эффект |
| --- | --- |
| `PREFLIGHT_RUN_TARGET_COMMANDS` | По умолчанию `true`, запускаются тесты и линтер проекта. При `false` выводится предупреждение. |
| `TRACKER_PREFLIGHT_ISSUE_KEY` | В прямом режиме Yandex добавляет комментарий к указанной задаче. Выбирайте тестовую задачу. |
| `GITLAB_PREFLIGHT_SOURCE_BRANCH` | Разрешает проверку записи через тестовый черновик MR. Выберите отдельную ветку. |

Если параметры записи отсутствуют, соответствующие проверки пропускаются с `WARN`. При `FAIL` процесс завершается с ошибкой. Для PostgreSQL проверяются соединение и схема. В managed процедура [отличается](MANAGED_SETTINGS.md#проверка-установки).

### Опрос и координация

| Параметр | Значение по умолчанию и действие |
| --- | --- |
| `POLL_INTERVAL_MINUTES` | 30 минут. У managed свой цикл. |
| `WORKER_RUN_ONCE` | `false`. Значение `true` запускает один **реальный** цикл с возможными изменениями задач, кода и MR. |
| `TARGET_ISSUE_KEY` | Без фильтра. В Yandex выбирает конкретную задачу, во внутреннем трекере задаёт внешний ключ для импорта и захвата. |
| `LOCK_BACKEND` | В Yandex `tracker` записывает аренду в комментарии, `none` отключает эту координацию. Для internal используйте `none`, собственные аренды трекера сохраняются. |
| `LOCK_TTL_SECONDS`, `LOCK_HEARTBEAT_SECONDS` | Срок аренды 900 секунд, продление через 60 секунд. |
| `LOCK_REDIS_URL`, `LOCK_POSTGRES_URL` | Зарезервированы. Выбор `redis` или `postgres` как `LOCK_BACKEND` вызывает ошибку. |

## Codex и окружение команд

| Параметр | Значение и назначение |
| --- | --- |
| `CODEX_HOME` | По умолчанию `~/.codex`. Выделите каталог с правом записи для служебной учётной записи. |
| `CODEX_API_KEY`, `OPENAI_API_KEY` | При непустом `CODEX_API_KEY` [исполнитель](../src/integrations/codex/auth.ts) пропускает проверку `codex login status`. Наличие ключа не подтверждает его работоспособность. Один `OPENAI_API_KEY` эту проверку не отменяет. |
| `CODEX_CLI_COMMAND`, `CODEX_CLI_ARGS_JSON`, `CODEX_EXEC_ARGS_JSON` | По умолчанию `codex` и два пустых JSON-массива строк. Первый набор аргументов идёт до `exec`, второй задаёт параметры `exec`. Исключите секреты из аргументов. |
| `CODEX_MODEL`, `CODEX_PROFILE` | Не заданы. Модель и профиль CLI можно закрепить явно. |
| `CODEX_ECONOMY_MODEL`, `CODEX_TOKEN_BUDGET` | Не заданы. Модель для простых изменений и лимит на запуск от 1 до 1 000 000 000 токенов. [Порядок учёта расхода](VALIDATION_POLICY.md#бюджет-агентов). |
| `WORKER_EXECUTION_ISOLATION` | `process` по умолчанию. `bubblewrap` включает [изоляцию на Linux](EXECUTION_ENVIRONMENT.md#изоляция-исполнителей), отдельные клоны задач Managed и пробные проверки по запросу администратора. |
| `WORKER_COMMAND_TIMEOUT_SECONDS` | Тайм-аут каждой изолированной команды проекта. Целое число от 1 до 3600, по умолчанию 300. Для Codex действует собственный тайм-аут. |
| `CODEX_SANDBOX` | В env/fleet по умолчанию `danger-full-access`, в managed — `workspace-write`. Для реализации предпочтите `workspace-write`. Для анализа доступен `read-only`. |
| `CODEX_TIMEOUT_SECONDS`, `CODEX_PROGRESS_LOG_INTERVAL_SECONDS` | На один процесс отводится 1800 секунд, период сообщений о ходе работы — 30 секунд. |
| `CODEX_LOG_FULL_EVENTS`, `CODEX_QUESTION_MARKER` | По умолчанию `false` и `AI_QUESTION:`. Полные события могут содержать исходный код и чувствительные данные. |
| `TEAM_MODE_ENABLED`, `TEAM_AGENT_PROFILES_JSON` | По умолчанию `false` и стандартная команда. Для одного репозитория можно задать JSON-массив до 12 [профилей](VALIDATION_POLICY.md#профили-команды). [Командный режим](VALIDATION_POLICY.md#командный-режим) требует независимого ревью. |
| `INDEPENDENT_REVIEWER_ENABLED` | По умолчанию `false`. Включает [независимое ревью до отправки в GitLab](VALIDATION_POLICY.md#независимое-ревью-перед-отправкой-в-gitlab). В managed переключатель находится в общих настройках. |
| `CODEX_SELF_REVIEW_ENABLED`, `CODEX_SELF_REVIEW_MAX_FIX_ATTEMPTS` | Отдельная самопроверка `codex exec review` в прямом процессе Yandex. По умолчанию выключена, лимит исправлений — 1. |

[Дочерние процессы](EXECUTION_ENVIRONMENT.md) получают раздельные наборы переменных. В режиме `process` для дополнительных имён используйте `WORKER_PROJECT_ENV_ALLOWLIST`, `WORKER_CODEX_ENV_ALLOWLIST` или `WORKER_GIT_ENV_ALLOWLIST`. Список задаётся через запятую, без масок и значений. Зарезервированные переменные, включая токены GitLab, трекера и Telegram, передавать через эти списки запрещено. Пример есть в [config/execution-environment.env.example](../config/execution-environment.env.example).

Ограничение окружения не изолирует файловую систему, `HOME`, сеть и сокеты. Команды проекта работают через оболочку вне песочницы Codex. Разделяйте доверенные и непроверенные проекты, каталоги с секретами и рабочие копии.

## Проверки качества

При реализации исполнитель идёт по таблице сверху вниз. Линтер и тесты обязательны, незаданные дополнительные проверки пропускаются. Ошибка включённой проверки блокирует публикацию.

| Переменная | Назначение |
| --- | --- |
| `TYPE_CHECK_COMMAND` | Проверка типов. |
| `LINT_COMMAND` | Линтер, по умолчанию `npm run lint`. |
| `TEST_COMMAND` | Тесты, по умолчанию `npm test`. |
| `BUILD_COMMAND` | Сборка. |
| `SECURITY_SCAN_COMMAND`, `SAST_COMMAND` | Проверка безопасности и статический анализ. |
| `COVERAGE_COMMAND`, `COVERAGE_REPORT_FILE`, `MIN_COVERAGE_PERCENT` | Отчёт Istanbul/Vitest с числом `total.lines.pct` из JSON-файла или stdout команды. Порог от 0 до 100, допускаются дроби. |
| `VISUAL_REGRESSION_COMMAND`, `VISUAL_REGRESSION_ARTIFACTS_DIR` | Команда визуальной регрессии и путь к артефактам в результате проверки. |
| `VISUAL_QA_DIR`, `VISUAL_QA_PATH` | Для [проверки интерфейса](VALIDATION_POLICY.md#visual-qa) задайте относительный каталог с `index.html` после сборки и локальную страницу, например `/catalog`. По умолчанию страница `/`. |
| `QA_SCENARIOS_ENABLED` | По умолчанию `false`. Для [проверки сценариев](VALIDATION_POLICY.md#пользовательские-сценарии-qa) нужен `VISUAL_QA_DIR`. |
| `VISUAL_QA_CHROMIUM_PATH`, `VISUAL_QA_ARTIFACTS_DIR` | Путь к Chromium и отдельный каталог для архива снимков. В образе Chromium уже установлен. Защитите снимки от постороннего доступа. |

`MAX_REVIEW_FIX_ATTEMPTS` по умолчанию равен `MAX_FIX_ATTEMPTS`. Для переменных окружения задавайте положительные целые числа. В управляемом проекте допускается и ноль.

### Приёмка до слияния

При `TASK_TRACKER_PROVIDER=internal` можно включить [приёмку до слияния](VALIDATION_POLICY.md#приёмка-до-слияния). Она требует независимого AI-ревью даже при `INDEPENDENT_REVIEWER_ENABLED=false`. После одобрения человеком воркер снимает пометку Draft для проверенной версии MR при синхронизации с GitLab. Слияние выполняется отдельно в GitLab.

| Переменная | Назначение |
| --- | --- |
| `PREMERGE_ACCEPTANCE_ENABLED` | По умолчанию `false`. Для приёмки без предпросмотра достаточно включить этот флаг. |
| `PREVIEW_DIR` | Необязательный каталог статической сборки с `index.html` от корня проекта, например `dist/browser`. Требуются включённая приёмка и `BUILD_COMMAND`. |
| `PREVIEW_PATH` | Начальная страница, например `/catalog`. По умолчанию `/`. Требуется `PREVIEW_DIR`. Указывайте локальный путь без домена, параметров и фрагмента. |
| `WORKER_PREVIEW_ROOT` | Общее для всех режимов хранилище сборок. Укажите существующий абсолютный путь вне рабочих копий, без символических ссылок, с правом записи для воркера. По умолчанию используется временный каталог ОС, обычно `/tmp`. |

Предпросмотр работает в обоих режимах `WORKER_EXECUTION_ISOLATION` и не требует Visual QA. На Linux воркер открывает копию статической сборки в Chromium без доступа к сети и без передачи секретов окружения. Для запуска на хосте проверьте `VISUAL_QA_CHROMIUM_PATH`. Используйте тестовые данные, исключите секреты из самой сборки.

Когда GitLab подтвердит слияние одобренной версии, внутренняя задача перейдёт в `done`. Без соответствующего одобрения после слияния требуется проверка человеком в `human_testing`. Откройте **Работа → Приёмка** и проверьте результат. Для прямого Yandex после слияния сохраняется логический статус `review` до ручной приёмки. [Правила проверок и восстановления](VALIDATION_POLICY.md).

## Маршрутизация задач

| Параметр | Значение по умолчанию и действие |
| --- | --- |
| `TASK_MODE` | `auto` использует результат `AI_ANALYSIS`. Альтернативы — `implement`, `decompose`, `analyze_only`, `human`. |
| `CONFIDENCE_IMPLEMENT_THRESHOLD`, `CONFIDENCE_HUMAN_THRESHOLD` | Пороги автоматической реализации и передачи человеку в процентах, по умолчанию 70 и 40. |
| `CONFIDENCE_PRIORITY_WEIGHT` | 2, вес уверенности при выборе кандидата в fleet. |
| `TASK_INTAKE_REVIEW_ENABLED`, `TASK_INTAKE_REVIEW_TAG`, `TASK_INTAKE_REVIEW_MAX_QUESTIONS` | В прямом Yandex можно проверять постановку до реализации. По умолчанию выключено, тег `ai_task_analysis`, до 5 вопросов. Допустимо от 1 до 10. |
| `DECOMPOSITION_MAX_SUBTASKS` | До 8 подзадач. |
| `DECOMPOSITION_CREATE_ISSUES`, `DECOMPOSITION_DRY_RUN` | По умолчанию `true` и `false`. Для подготовки плана `AI_DECOMPOSITION` в Yandex без создания подзадач установите `DECOMPOSITION_DRY_RUN=true`. |
| `DECOMPOSITION_DEFAULT_SUBTASK_TAG`, `DECOMPOSITION_SUBTASK_TITLE_PREFIX` | Тег `ai_dev` и префикс `[AI split]`. |
| `DEPENDENCY_ENFORCEMENT`, `DEPENDENCY_UNKNOWN_STATUS_POLICY` | `true` и `block`. Для неизвестного состояния зависимости также допустимы `warn` и `ignore`. |

## Предложения и менеджер проектов

Менеджер проектов требует `TASK_TRACKER_PROVIDER=internal`. В env/fleet включите `PROJECT_MANAGER_ENABLED=true`, в managed используйте [общие настройки](MANAGED_SETTINGS.md#агенты-и-telegram). Доступ к запуску через `POST /api/project-manager/runs` получают оператор и администратор при наличии активного модуля. Действующие компоненты описаны в [архитектуре](ARCHITECTURE.md). [Исходный план](PROJECT_MANAGER_SUBSYSTEM_ROADMAP.md) оставлен для справки.

| Параметр | Значение по умолчанию и действие |
| --- | --- |
| `AI_PROPOSALS_ENABLED`, `AUTO_EXECUTE_LOW_RISK_ENABLED` | Предложения включены, автоматическое исполнение отключено. |
| `AI_PROPOSAL_ALLOWED_TASK_TYPES_JSON`, `PROJECT_MANAGER_ALLOWED_TASK_TYPES_JSON` | Оба списка по умолчанию `["documentation","tests_only","dependency_update"]`. |
| `AI_PROPOSAL_DAILY_LIMIT`, `AI_PROPOSAL_WINDOW_LIMIT`, `AI_PROPOSAL_WINDOW_SECONDS` | До 20 предложений в сутки и 5 за 3600 секунд. |
| `PROJECT_MANAGER_RUN_ONCE`, `PROJECT_MANAGER_INTERVAL_MINUTES` | Разбираются как `false` и `1440`. Самостоятельный запуск по расписанию этими полями в текущем приложении не подключён. |
| `PROJECT_MANAGER_FOCUS_AREAS_JSON` | Приоритетные темы, JSON-массив строк. По умолчанию пуст. |
| `PROJECT_MANAGER_MAX_GOALS_PER_RUN`, `PROJECT_MANAGER_MAX_TASK_PROPOSALS_PER_GOAL` | По 5, для каждого параметра допустимо от 1 до 20. |
| `PROJECT_MANAGER_DEFAULT_AUTONOMY_LEVEL` | `proposal_only`. Также доступны `auto_triage` и `auto_execute_low_risk`. |
| `PROJECT_MANAGER_AUTO_APPROVE_LOW_RISK`, `PROJECT_MANAGER_REQUIRE_HUMAN_GOAL_APPROVAL` | Автосогласование отключено, подтверждение целей человеком включено. |
| `PROJECT_MANAGER_REPOSITORY_SCAN_ENABLED`, `PROJECT_MANAGER_REPOSITORY_SCAN_MAX_FILES` | Сканирование репозитория выключено, лимит 200 файлов. |

## Локальная память репозиториев

| Параметр | Значение по умолчанию и действие |
| --- | --- |
| `MEMORY_ENABLED`, `MEMORY_DIR` | `false`, каталог `/workspace/ai-developer-memory`. Выделите постоянное хранилище вне репозитория. |
| `MEMORY_MAX_CONTEXT_CHARS`, `MEMORY_SIMILAR_FAILURE_LIMIT` | До 6000 символов и 3 похожих ошибок. |
| `MEMORY_STRICT`, `MEMORY_INCLUDE_DRAFT_RULES` | Оба `false`. Строгий режим и включение черновиков правил в контекст. |
| `MEMORY_BOOTSTRAP_ON_START`, `MEMORY_REFRESH_ON_PREFLIGHT`, `MEMORY_BOOTSTRAP_CODEX_SANDBOX` | Разбираются как `false`, `false` и `inherit`. Не рассчитывайте на автоматическое создание и обновление файлов при старте или preflight. |

Для совместимости читается и старое имя `MEMORY_REFRESH_ON_PRELIGHT`, если `MEMORY_REFRESH_ON_PREFLIGHT` не задано.

Проверьте [формат и права доступа к памяти](MEMORY_LIFECYCLE.md). Для проверки каталога из `.env` используйте `node --env-file=.env --import tsx src/memoryValidate.ts`. Скрипт `npm run memory:validate` ожидает переменные процесса.

## Консоль и доступ к API

Для работы с задачами в консоли нужен внутренний трекер. В env/fleet соберите интерфейс командами `npm --prefix web ci` и `npm run web:build`. Docker-образ уже содержит сборку. Пример для локального запуска на **однопользовательской машине** с внутренним трекером и без обратного прокси приведён ниже.

```dotenv
TASK_TRACKER_UI_ENABLED=true
TASK_TRACKER_UI_BIND_HOST=127.0.0.1
TASK_TRACKER_UI_PORT=9464
TASK_TRACKER_UI_STATIC_DIR=web/dist/task-tracker-console/browser
TASK_TRACKER_HUMAN_AUTH_MODE=localhost
```

Откройте `http://127.0.0.1:9464/tasks/`. Без `TASK_TRACKER_UI_STATIC_DIR` API работает, а запрос к интерфейсу возвращает `503`. Если каталог указан, сервер при запуске проверяет наличие `index.html`.

| Параметр | Как действует |
| --- | --- |
| `TASK_TRACKER_UI_ENABLED` | По умолчанию `false`. Включает консоль и API на общем HTTP-сервере, в том числе при `OBSERVABILITY_ENABLED=false`. |
| `TASK_TRACKER_UI_PATH`, `TASK_TRACKER_UI_API_PATH`, `TASK_TRACKER_UI_ASSET_PATH` | По умолчанию `/tasks`, `/api`, `/tasks/assets`. Каталог ресурсов должен находиться внутри пути UI. В поставляемой Angular-сборке закреплены `/tasks/` и `/api`. Не меняйте пути только на сервере. |
| `TASK_TRACKER_HUMAN_AUTH_MODE` | В env/fleet по умолчанию `trusted_proxy`. Допустимы также `localhost` и `bearer`. В managed без Compose действует другой [набор ограничений](MANAGED_SETTINGS.md#bootstrap-параметры-и-безопасность). |
| `TASK_TRACKER_TRUSTED_USER_HEADER`, `TASK_TRACKER_TRUSTED_ROLE_HEADER` | По умолчанию `x-task-tracker-user` и `x-task-tracker-role`. Идентификатор и роль устанавливает доверенный прокси. |
| `TASK_TRACKER_SYSTEM_TOKEN` | Bearer-токен службы `system` с правами администратора. Требуется для системного создания задач с ключом идемпотентности. |
| `TASK_TRACKER_AGENT_TOKEN` | Отдельный Bearer-токен службы `agent` с правами оператора. Агенту запрещено принимать результат и возвращать задачу на доработку через API приёмки. |
| `AI_WORKSPACE_DIR` | По умолчанию пуст. Для раздела **Планирование → Обсуждения** задайте защищённый каталог, в Compose удобно использовать `/ai-dialogues`. Один процесс API на каталог. |

Сервер сначала проверяет настроенные Bearer-токены **при любом режиме**. В режиме `bearer` остальные запросы к защищённому API получают `401`. В других режимах после токенов проверяются заголовки пользователя. Локальное соединение без идентичности получает права администратора при `localhost` и анонимный доступ на чтение при `trusted_proxy`.

При `trusted_proxy` закройте прямой доступ к серверу. Прокси должен проверять пользователя, удалять входящие заголовки идентичности и задавать свои. Очистите также резервные `X-Forwarded-User`, `X-Forwarded-Role`, `X-Auth-Request-User`, `X-Auth-Request-Role` и `X-Remote-User`. Не пропускайте произвольный `Authorization`. Используйте TLS. Для внешнего адреса привязки проверка env/fleet с internal требует оба служебных токена и отклоняет `localhost`. Выдайте разные случайные значения.

Возможности текущего пользователя возвращает `GET /api/session`. Права накапливаются по ролям, наличие разделов также зависит от включённых модулей.

| Минимальная роль | Доступ |
| --- | --- |
| `viewer` | Очередь, AI-команда, отчёты приёмки, предложения, операции и доступные цели. |
| `developer` | Создание, правка, ответы, отмена и возобновление задач. Решения по предложениям, декомпозиции и приёмке, работа с целями. |
| `operator` | Удержание, повторы, восстановление, повторный анализ и управление выполнением в разделе «AI-команда». Запуск менеджера проектов и подготовка задач по целям. |
| `admin` | Чтение и согласование правил при включённой памяти. Обсуждения при заданном `AI_WORKSPACE_DIR`. Настройки и конструктор агентов доступны только в managed. |

## Наблюдаемость и метрики

У консоли, API, состояния сервера, метрик и Telegram webhook один адрес. Для хоста приоритет у `TASK_TRACKER_UI_BIND_HOST`, затем `OBSERVABILITY_HOST` и `METRICS_HOST`. Для порта аналогично используются `TASK_TRACKER_UI_PORT`, `OBSERVABILITY_PORT` и `METRICS_PORT`. По умолчанию сервер слушает `127.0.0.1:9464`. Защитите диагностические маршруты отдельно, авторизация API на них не распространяется.

| Параметр | Значение по умолчанию и действие |
| --- | --- |
| `OBSERVABILITY_ENABLED`, `OBSERVABILITY_STRICT_STARTUP` | `false` и `true`. Второй флаг останавливает запуск при ошибке старта HTTP-сервера. |
| `OBSERVABILITY_BASE_URL` | По умолчанию HTTP-адрес сервера. Для Telegram webhook укажите публичный HTTPS-адрес прокси. |
| `HEALTH_PATH`, `READY_PATH` | `/healthz` и `/readyz`. |
| `METRICS_ENABLED`, `METRICS_PATH` | `true` и `/metrics` при работающем HTTP-сервере. |
| `OBSERVABILITY_EVENT_STORE`, `OBSERVABILITY_EVENT_STORE_FILE` | По умолчанию `memory`. Для `file` задайте путь к файлу событий JSONL вне репозитория. |
| `OBSERVABILITY_EVENT_RETENTION`, `OBSERVABILITY_REDACT_MAX_CHARS` | 1000 событий и 4000 символов. |
| `ALERTS_ENABLED`, `ALERT_CHANNELS` | Отключены. Укажите через запятую нужные каналы `webhook`, `slack`, `telegram`. |
| `ALERT_WEBHOOK_URL`, `SLACK_WEBHOOK_URL` | Адреса соответствующих каналов. Храните как секреты. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Токен и чат для уведомлений. У ассистента отдельные настройки. |
| `ALERT_MIN_SEVERITY`, `ALERT_DEDUP_WINDOW_SECONDS` | `warning` и 900 секунд. Допустимы также `info` и `error`. |
| `ALERT_QUEUE_BLOCKED_CYCLES` | Порог для уведомления о заблокированной очереди. По умолчанию 3 цикла. |
| `ALERT_WORKER_STALE_SECONDS` | Зарезервированный параметр, по умолчанию 300 секунд. Самостоятельного уведомления о пропаже воркера этот параметр не включает. |
| `ALERT_CODEX_TIMEOUT_THRESHOLD`, `ALERT_CODEX_TIMEOUT_WINDOW_SECONDS` | 3 тайм-аута за 3600 секунд. |
| `ALERT_VALIDATION_FAILURE_THRESHOLD`, `ALERT_VALIDATION_FAILURE_WINDOW_SECONDS` | 3 ошибки проверок за 3600 секунд. |

[Маршруты, метрики, события и диагностика](OBSERVABILITY_RUNBOOK.md).

## Telegram Assistant

В env/fleet создайте отдельного бота. Для managed используйте [интерфейс](MANAGED_SETTINGS.md#агенты-и-telegram). Убедитесь, что бота не опрашивает другой процесс. При запуске polling удаляет прежний webhook. Начните с личных чатов и конкретных ID пользователей.

| Параметр | Значение и назначение |
| --- | --- |
| `TELEGRAM_ASSISTANT_ENABLED`, `TELEGRAM_ASSISTANT_BOT_TOKEN`, `TELEGRAM_ASSISTANT_BOT_USERNAME` | По умолчанию выключен. Укажите токен и список разрешённых чатов, пользователей или ролей. При `NODE_ENV=production` пустые списки блокируют запуск. Имя бота опционально. |
| `TELEGRAM_ASSISTANT_MODE`, `TELEGRAM_ASSISTANT_POLL_INTERVAL_SECONDS` | По умолчанию `polling` раз в 2 секунды. Альтернатива — `webhook`. |
| `TELEGRAM_WEBHOOK_PATH`, `TELEGRAM_WEBHOOK_SECRET_TOKEN` | Задавайте только в режиме webhook. Нужны отдельный непустой маршрут, секрет, включённый HTTP-сервер и публичный HTTPS-адрес в `OBSERVABILITY_BASE_URL`. |
| `TELEGRAM_ALLOWED_CHAT_IDS`, `TELEGRAM_ALLOWED_USER_IDS` | Списки ID через запятую. Одного разрешения чата для записи недостаточно. |
| `TELEGRAM_DEVELOPER_USER_IDS`, `TELEGRAM_OPERATOR_USER_IDS`, `TELEGRAM_ADMIN_USER_IDS` | ID пользователей с соответствующими ролями. |
| `TELEGRAM_GROUP_MODE` | `mentions_and_replies`. Также доступны `private_only` и `all_messages`. |
| `TELEGRAM_CONFIRM_WRITE_ACTIONS`, `TELEGRAM_TASK_CREATION_ENABLED` | По умолчанию оба `true`. Для создания задач требуется internal. При прямом Yandex выключите создание. |
| `TELEGRAM_DEFAULT_REPOSITORY`, `TELEGRAM_USER_TASK_CREATION_DAILY_LIMIT` | Профиль по умолчанию не задан. Лимит 20 задач на пользователя за сутки. |
| `TELEGRAM_PROJECT_QA_ENABLED`, `TELEGRAM_USER_CODEX_QA_DAILY_LIMIT` | Ответы по проекту выключены. Лимит 50 запросов в сутки на пользователя. |
| `TELEGRAM_CODEX_MODEL`, `TELEGRAM_CODEX_TIMEOUT_SECONDS`, `TELEGRAM_CODEX_MAX_CONTEXT_CHARS` | Основная модель, 120 секунд и 12 000 символов. |
| `TELEGRAM_MAX_QUEUED_MESSAGES_PER_CHAT`, `TELEGRAM_MAX_INBOUND_MESSAGE_AGE_SECONDS`, `TELEGRAM_CONVERSATION_RETENTION_DAYS` | До 20 сообщений в очереди чата, возраст до 300 секунд, срок хранения 14 дней. |
| `TELEGRAM_MEDIA_ENABLED`, `TELEGRAM_MEDIA_MAX_BYTES`, `TELEGRAM_MEDIA_ALLOWED_MIME_TYPES` | Вложения выключены. Лимит 10 485 760 байт. Типы `image/png,image/jpeg,image/webp,text/plain`. |
| `TELEGRAM_SELF_IMPROVEMENT_REPOSITORY` | Для самоулучшения нужен существующий профиль, internal, включённый ассистент и ID администратора. Для одиночного профиля имя `default`. |
| `TELEGRAM_CTO_ENABLED`, `TELEGRAM_CTO_ADMIN_ID` | Сводка выключена. Требуются internal, включённый ассистент и числовой ID получателя из списка администраторов. Первым откройте чат и отправьте `/start`. |
| `TELEGRAM_CTO_TIME`, `TELEGRAM_CTO_TIME_ZONE`, `TELEGRAM_CTO_USE_CODEX` | Каждый день в `09:00` по `UTC` при включённой сводке. Допустима зона IANA, например `Asia/Yekaterinburg`. Использование Codex выключено. |

### Автоматизация профиля и цифровой двойник

Обе функции по умолчанию выключены. **[Цифровой двойник](../src/domain/telegramAssistant/assistantCodex.ts) запрашивает только `read-only` при запуске, продолжении и восстановлении сеанса Codex.** Изолируйте файлы, секреты и сеть. До включения согласуйте с владельцем доступ, право `can_reply`, сроки хранения и аудит. Проверяйте отдельно возможность автоматического ответа от имени владельца. [Правила создания задач через Telegram](TELEGRAM_TASK_INTAKE.md).

| Параметр | Значение по умолчанию |
| --- | --- |
| `TELEGRAM_PROFILE_AUTOMATION_ENABLED`, `TELEGRAM_PROFILE_AUTOMATION_AUTO_REPLY_ENABLED` | Оба `false`. |
| `TELEGRAM_PROFILE_AUTOMATION_REQUIRE_OWNER_APPROVAL`, `TELEGRAM_PROFILE_AUTOMATION_PROJECT_QA_ENABLED` | Подтверждение владельца включено, ответы по проекту выключены. |
| `TELEGRAM_PROFILE_AUTOMATION_ALLOWED_OWNER_IDS`, `TELEGRAM_PROFILE_AUTOMATION_ALLOWED_CHAT_IDS`, `TELEGRAM_PROFILE_AUTOMATION_MAX_MESSAGE_AGE_SECONDS` | Пустые списки и 300 секунд. |
| `TELEGRAM_DIGITAL_TWIN_ENABLED`, `TELEGRAM_DIGITAL_TWIN_AUTO_REPLY_ENABLED`, `TELEGRAM_DIGITAL_TWIN_FULL_ACCESS` | По умолчанию `false`, `true`, `false`. Удалите устаревший флаг полного доступа или задайте `false`. При включённом двойнике значение `true` вызывает ошибку конфигурации, при выключенном игнорируется. |
| `TELEGRAM_DIGITAL_TWIN_SESSION_TTL_DAYS`, `TELEGRAM_DIGITAL_TWIN_SUMMARY_REFRESH_MESSAGE_INTERVAL`, `TELEGRAM_DIGITAL_TWIN_MAX_RECENT_MESSAGES` | 0 дней, обновление сводки каждые 20 сообщений, до 20 последних сообщений. |
| `TELEGRAM_DIGITAL_TWIN_CODEX_TIMEOUT_SECONDS` | 120 секунд. |
| `TELEGRAM_DIGITAL_TWIN_REDACTED_RETENTION_DAYS`, `TELEGRAM_DIGITAL_TWIN_FULL_TEXT_RETENTION_DAYS` | 30 и 0 дней соответственно. |
| `TELEGRAM_DIGITAL_TWIN_AUDIT_ENCRYPTION_KEY_ENV` | Имя переменной с ключом аудита, по умолчанию не задано. |
| `TELEGRAM_DIGITAL_TWIN_PERSONA_PROFILE_VERSION`, `TELEGRAM_DIGITAL_TWIN_OWNER_STYLE_PROMPT` | Версия `default` и пустая инструкция. |

## Docker и вспомогательные команды

- [compose.yaml](../compose.yaml) предназначен для локальной разработки с тестовыми реквизитами PostgreSQL. Он подставляет собственные `TASK_TRACKER_DATABASE_URL`, `REPO_PATH` и `CODEX_HOME`, запускает миграции и публикует порт `9464` на всех интерфейсах хоста. До включения внешнего адреса сервера ограничьте публикацию порта и доступ к сети. Для управляемой установки есть [отдельный Compose](../compose.managed.yaml).
- `TARGET_REPO_PATH` и `HOST_CODEX_HOME` обязательны для обычного Compose. Первый каталог доступен на запись, второй смонтирован для чтения в `/host-codex` (`HOST_CODEX_HOME_MOUNT`). Если в томе нет `auth.json`, а в исходном каталоге он есть, скрипт копирует **весь** каталог. Используйте отдельную служебную учётную запись. `WAREHOUSE_FRONT_REPO_PATH` из шаблона штатный Compose и код не используют.
- [Скрипт подготовки](../scripts/bootstrap-codex-home.mjs) `npm run bootstrap:codex-home` читает `SOURCE_CODEX_HOME` и `TARGET_CODEX_HOME`, по умолчанию `~/.codex` и `.codex-home` в текущем каталоге. Проверьте права на обе директории.
- `npm run verify:codex-cli` проверяет интерфейс CLI. `CODEX_CONTRACT_LIVE=1` дополнительно вызывает модель и может расходовать токены. Для диагностики см. [авторизацию Codex](CODEX_AUTH_TROUBLESHOOTING.md).

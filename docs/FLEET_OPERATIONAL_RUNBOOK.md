# Запуск нескольких репозиториев (fleet mode)

Fleet читает список проектов из YAML или JSON по пути `WORKER_CONFIG_FILE`. У каждого проекта своя рабочая копия, ветка, ID GitLab, очереди, теги и команды проверок. URL и токен GitLab общие для файла. Можно выбрать прямой Yandex Tracker или внутренний трекер.

Если вам нужно подключать репозитории в браузере без подготовки рабочих копий, используйте [Managed](MANAGED_SETTINGS.md). Этот режим несовместим с `WORKER_CONFIG_FILE`. При запуске без Managed и без файла профилей создаётся единственный профиль `default` из переменных окружения.

## Подготовка

1. Установите зависимости командой `npm ci`. Настройте `.env` по [справочнику](ENV_CONFIGURATION.md). Секреты передавайте через переменные окружения.
2. Создайте отдельную рабочую копию для каждого профиля. Установите зависимости проекта и проверьте доступ Git к целевой ветке. Образ воркера не содержит все инструменты из примера, например Go.
3. Подберите уникальные `name`. Загрузчик отклоняет дубликаты и имена, которые превращаются в одинаковый ключ памяти. Для каждого проекта нужны `repoPath`, строковый `gitlabProjectId` и непустой список `queues`. По умолчанию `tags` равен `[ai_dev]`. Явно пустой список недопустим.
4. Убедитесь, что все пути видны из процесса воркера. Стандартный `compose.yaml` монтирует один целевой репозиторий. Для нескольких профилей добавьте отдельные монтирования и сам файл Fleet. Не подключайте к воркеру каталог с чужими секретами.

## Пример YAML-конфигурации

```yaml
worker:
  id: worker-1
  pollIntervalMinutes: 10
  runOnce: false

taskTracker:
  provider: yandex

tracker:
  tokenEnv: TRACKER_TOKEN
  orgIdEnv: TRACKER_ORG_ID
  orgHeader: X-Cloud-Org-ID
  apiBaseUrl: https://api.tracker.yandex.net/v3
  statusMapFile: config/trackerStatusMap.example.json

gitlab:
  urlEnv: GITLAB_URL
  tokenEnv: GITLAB_TOKEN

codex:
  homeEnv: CODEX_HOME
  cliCommand: codex
  sandbox: workspace-write
  timeoutSeconds: 1800

coordination:
  lockBackend: tracker
  ttlSeconds: 900
  heartbeatSeconds: 60

priorityQueue:
  manualOverrideTags: [ai_priority]
  priorityWeights:
    blocker: 1000
    critical: 700
    high: 400
    normal: 100
    low: 0
  tagBoosts:
    urgent: 250
  componentBoosts:
    payments: 300
  deadlineBoost:
    dueToday: 300
    overdue: 600
  createdAtTieBreaker: oldest

repositories:
  - name: client-application
    repoPath: /workspace/client-app
    gitlabProjectId: "42"
    gitRemoteName: origin
    baseBranch: main
    queues: [FRONTEND]
    tags: [ai_dev]
    testCommand: npm test
    lintCommand: npm run lint
    typeCheckCommand: npm run typecheck
    buildCommand: npm run build

  - name: backend-api
    repoPath: /workspace/backend
    gitlabProjectId: "43"
    gitRemoteName: origin
    baseBranch: develop
    queues: [BACKEND]
    tags: [ai_dev]
    testCommand: go test ./...
    lintCommand: golangci-lint run
```

## Запуск

В примере выбран Yandex Tracker. Сохраните файл как `worker.config.yaml` в корне проекта. Заполните в `.env` ключи `TRACKER_TOKEN`, `TRACKER_ORG_ID`, `GITLAB_URL` и `GITLAB_TOKEN`. Проверьте карту статусов и `CODEX_HOME`. Относительные пути разрешаются от рабочего каталога процесса.

Проверьте значения в `.env` перед запуском. Например, `POLL_INTERVAL_MINUTES`, `WORKER_RUN_ONCE`, `LOCK_BACKEND` и `TASK_TRACKER_PROVIDER` имеют приоритет над соответствующими полями YAML. Для идентификатора воркера приоритет у `worker.id`. Не запускайте несколько экземпляров с одним ID.

В Bash выполните следующие команды.

```bash
export WORKER_CONFIG_FILE="$PWD/worker.config.yaml"
npm run preflight
```

В PowerShell задайте переменную в том же окне, где будете запускать воркер.

```powershell
$env:WORKER_CONFIG_FILE = Join-Path (Get-Location) 'worker.config.yaml'
npm run preflight
```

Preflight проверяет профили параллельно. По умолчанию он запускает тесты и линтер каждого проекта. До проверки команд задайте `PREFLIGHT_RUN_TARGET_COMMANDS=false` и оставьте пустыми `TRACKER_PREFLIGHT_ISSUE_KEY` и `GITLAB_PREFLIGHT_SOURCE_BRANCH`. После успешной проверки выполните `npm run dev` в том же терминале. Даже при `WORKER_RUN_ONCE=true` возможны изменения кода, push и создание MR.

## Маршрутизация и приоритет

### Прямой Yandex Tracker

Воркер запрашивает кандидатов для каждой пары `queues` и `tags`. Для отнесения задачи к профилю подходят очередь из списка и хотя бы один общий тег. Избегайте перекрывающихся правил между проектами. В [расчёте приоритета](../src/domain/priorityQueue.ts) участвуют вес приоритета, срок, теги, компоненты, ручное повышение через `manualOverrideTags` и уверенность анализа. При равенстве по умолчанию первой идёт более старая задача. Если получить аренду не удаётся, воркер проверяет следующего кандидата.

### Внутренний трекер

В `.env` укажите [подключение к PostgreSQL](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md#включение). В YAML выше замените `taskTracker.provider` на `internal` и `coordination.lockBackend` на `none`. В `.env` также замените `LOCK_BACKEND=tracker` на `LOCK_BACKEND=none`. Примените миграции перед проверкой. Для `standalone` раздел `tracker` с настройками Yandex можно убрать.

При создании задачи укажите `repositoryName`, совпадающий с `name` профиля, очередь из `queues` и хотя бы один тег из `tags`. PostgreSQL сравнивает значения с учётом регистра. Пример для первого профиля — `client-application`, `FRONTEND` и `ai_dev`.

Настройки `priorityQueue` относятся к прямому Yandex. [Запрос PostgreSQL](../src/integrations/internalTracker/postgresTaskTracker.ts) использует собственные веса приоритета, срок, тег `ai_priority` и уверенность анализа. При равном результате учитываются срок, время создания и ID. Воркер также сверяет задачи в `review` с GitLab перед получением новой задачи.

### Приёмка до слияния

Только для `taskTracker.provider: internal` включите [приёмку до слияния](VALIDATION_POLICY.md#приёмка-до-слияния) в нужных профилях `repositories[]`. По умолчанию она выключена. Переменные одиночного проекта `PREMERGE_ACCEPTANCE_ENABLED`, `PREVIEW_DIR` и `PREVIEW_PATH` профили Fleet не заполняют.

В профиле `client-application` из примера выше можно оставить команду сборки и добавить три поля.

```yaml
    buildCommand: npm run build
    premergeAcceptanceEnabled: true
    previewDir: dist/browser
    previewPath: /catalog
```

Для проекта без предпросмотра достаточно `premergeAcceptanceEnabled: true`. Если задан `previewDir`, команда `buildCommand` должна создать статический сайт с `index.html` в этом каталоге относительно корня проекта. Начальная страница `previewPath` по умолчанию равна `/`. Visual QA включать не требуется. На Linux проверьте Chromium и [хранилище сборок](ENV_CONFIGURATION.md#приёмка-до-слияния) в `WORKER_PREVIEW_ROOT`.

Воркер проведёт обязательное независимое ревью и создаст черновик MR. После подтверждения человеком в **Работа → Приёмка** воркер снимет пометку Draft при следующей успешной синхронизации. Слияние выполните в GitLab.

## Блокировки и координация

- **Yandex.** При `LOCK_BACKEND=tracker` аренда записывается в комментариях `AI LEASE:`. Следите за временем обновления и истечения. Значение `none` отключает эту координацию. Для общего каталога не полагайтесь на комментарии как на транзакционную блокировку.
- **Внутренний трекер.** Укажите `LOCK_BACKEND=none`. PostgreSQL резервирует задачу и ключ репозитория в одной транзакции. Не назначайте одной физической рабочей копии разные `repoPathKey`. База не сопоставляет ключи с файловой системой.
- **Оба режима.** Укажите интервал heartbeat существенно меньше TTL. Пример — `LOCK_TTL_SECONDS=900` и `LOCK_HEARTBEAT_SECONDS=60`. Значения `redis` и `postgres` для `LOCK_BACKEND` не реализованы.

Если старая аренда истекла после начала выполнения, сначала остановите прежнего исполнителя. Для внутреннего трекера следуйте [процедуре восстановления](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md#восстановление-после-истечения-lease).

## Восстановление из статуса review

1. Проверьте состояние MR в GitLab, доступ на чтение, ветку и IID. Убедитесь, что воркер продолжает опрашивать нужный профиль.
2. Для Yandex сверьте комментарий `AI MR` и переходы по `TRACKER_STATUS_MAP_FILE`. Для внутреннего трекера проверьте связь задачи с MR, события и текущий статус.
3. Во внутреннем трекере после слияния одобренной версии дождитесь `done`. Если одобрения для этой версии нет, задача перейдёт в `human_testing`. Разработчик, оператор или администратор может открыть [приёмку](CONSOLE_GUIDE.md), проверить критерии и принять результат либо вернуть задачу на доработку.

[Архитектура](ARCHITECTURE.md) · [Командный режим и профили агентов](VALIDATION_POLICY.md#командный-режим) · [Настройка окружения](ENV_CONFIGURATION.md)

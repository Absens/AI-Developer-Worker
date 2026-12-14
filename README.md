# AI Developer Worker

AI Developer Worker выполняет задачи разработки в ваших GitLab-репозиториях. Воркер берёт задачу из внутреннего трекера или Yandex Tracker, запускает Codex CLI, проверяет изменения и открывает или обновляет Merge Request (MR). Слияние в GitLab и развёртывание выполняются отдельно.

[Быстрый старт](#быстрый-старт) · [Руководство по консоли](docs/CONSOLE_GUIDE.md) · [Настройка агентов](docs/MANAGED_SETTINGS.md#конструктор-агентов) · [Справочник параметров](docs/ENV_CONFIGURATION.md) · [Все руководства](docs/README.md)

## С чего начать

| Ваша задача | Как запустить |
| --- | --- |
| Подключить первый проект из веб-консоли без локальной копии репозитория | [Managed в Docker](#managed-в-docker). PostgreSQL и рабочие каталоги хранятся в томах, настройки проектов задаёт администратор |
| Работать с уже подготовленным репозиторием и своим трекером | [Один проект через `.env`](#один-проект-через-env) или [обычный Docker Compose](docs/LOCAL_DOCKER_RUN.md) |
| Управлять несколькими готовыми копиями репозиториев через YAML или JSON | [Fleet](docs/FLEET_OPERATIONAL_RUNBOOK.md). Поддерживает внутренний трекер и Yandex Tracker |
| Поставить или принять задачу в существующей установке | [Веб-консоль](docs/CONSOLE_GUIDE.md) или [Telegram](docs/TELEGRAM_TASK_INTAKE.md) |
| Внести изменения в сам Worker | [Архитектура](docs/ARCHITECTURE.md), [проверки CI](docs/CI_RUNBOOK.md) и [разработка интерфейса](web/README.md) |

## Быстрый старт

### Managed в Docker

Нужны Docker с Compose v2 и доступ к GitLab по HTTPS. Генератор конфигурации можно запустить через Node.js 22+ или [в контейнере](docs/LOCAL_DOCKER_RUN.md#1-создайте-настройки-установки). Выполняйте команды из корня проекта. Если уже используете обычный Compose, выделите отдельный проект Compose и свободный порт, чтобы два запуска не управляли одними и теми же сервисами.

1. Замените `https://gitlab.example.com` на адрес своего GitLab без пути и завершающего слеша. Для GitLab.com используйте `https://gitlab.com`. Генератор создаст `.env.managed` один раз. Сохраните резервную копию `SETTINGS_ENCRYPTION_KEY` отдельно от БД.

   ```bash
   node scripts/init-managed-env.mjs https://gitlab.example.com
   docker compose --env-file .env.managed -f compose.managed.yaml config --quiet
   docker compose --env-file .env.managed -f compose.managed.yaml build worker
   ```

2. Авторизуйте Codex в отдельном томе. Вместо входа по коду устройства можно настроить `CODEX_API_KEY` в `.env.managed` по [инструкции](docs/MANAGED_SETTINGS.md).

   ```bash
   docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login --device-auth
   docker compose --env-file .env.managed -f compose.managed.yaml run --rm --no-deps --entrypoint codex worker login status
   ```

3. Запустите сервисы. Воркер сам применит миграции PostgreSQL. Отдельная команда `npm run tracker:migrate` здесь не нужна.

   ```bash
   docker compose --env-file .env.managed -f compose.managed.yaml up -d
   docker compose --env-file .env.managed -f compose.managed.yaml ps
   ```

4. Откройте [настройки](http://127.0.0.1:9464/tasks/settings) на машине с Docker. Введите `TASK_TRACKER_SYSTEM_TOKEN` из `.env.managed` в форму входа. Для удалённого сервера используйте защищённый доступ. Не публикуйте токен в URL, логах или скриншотах.
5. [Подключите GitLab и добавьте проект](docs/MANAGED_SETTINGS.md#порядок-добавления-проекта). Проверьте ветку, команды сборки и тестов, дождитесь применения настроек. Сначала сохраните пробную задачу в черновики. При отправке в очередь воркер сможет менять код и создавать MR.

**Диагностика проекта** доступна администратору в разделе **Настройки → Проекты → Проверить готовность**. Проверка не расходует токены модели и не публикует изменения. Для пробного запуска тестов и сборки без сети включите [изоляцию исполнителей на Linux](docs/EXECUTION_ENVIRONMENT.md#изоляция-исполнителей) через `WORKER_EXECUTION_ISOLATION=bubblewrap`. В этом режиме Managed создаёт отдельную рабочую копию каждой задачи.

**Обсуждения с Codex** включаются отдельно. Добавьте `AI_WORKSPACE_DIR=/ai-dialogues` в `.env.managed` и повторите команду `up -d`. История хранится в отдельном томе. Доступ к диалогам есть только у администратора.

### Один проект через .env

Этот путь подходит для готовой рабочей копии. Для сервера нужны Node.js 22 или новее, npm, Git и авторизованный Codex CLI. Если собираете Angular, используйте Node.js 22.12+ в ветке 22 или Node.js 24. В Docker версия Codex CLI закреплена в [Dockerfile](Dockerfile).

```bash
npm ci
(umask 077 && set -C && cat .env.example > .env)
```

Команда создания `.env` в Bash не перезаписывает существующий файл. Для [Windows](docs/WINDOWS_POWERSHELL_QUICKSTART.md) используйте PowerShell.

В `.env` укажите GitLab (`GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_PROJECT_ID`), локальный путь `REPO_PATH`, ветку `BASE_BRANCH`, отдельный каталог `CODEX_HOME` с правом записи и уникальный `WORKER_ID`. Сверьте `TEST_COMMAND` и `LINT_COMMAND` с командами целевого проекта. Убедитесь, что Git может читать и отправлять изменения. В шаблоне указаны контейнерные пути и `CODEX_SANDBOX=workspace-write`. Перед запуском настройте [изоляцию процессов](docs/EXECUTION_ENVIRONMENT.md).

Выберите один источник задач.

- **Yandex Tracker.** Оставьте `TASK_TRACKER_PROVIDER=yandex` и `LOCK_BACKEND=tracker`. Задайте `TRACKER_TOKEN`, `TRACKER_ORG_ID`, `TRACKER_DEFAULT_QUEUE`, `TRACKER_TAG` и путь `TRACKER_STATUS_MAP_FILE` к [карте статусов](config/trackerStatusMap.example.json). Перейдите к [проверке запуска](#проверка-запуска-через-env).
- **Внутренний трекер.** Создайте БД и пользователя PostgreSQL. Замените соответствующие строки в `.env`, включая `LOCK_BACKEND`. Подставьте свой URL вместо примера. Внутренний трекер сам резервирует задачу и репозиторий в PostgreSQL.

```env
TASK_TRACKER_PROVIDER=internal
TASK_TRACKER_STORAGE=postgres
TASK_TRACKER_DATABASE_URL=postgresql://tracker:YOUR_PASSWORD@127.0.0.1:5432/ai_developer_tasks
TASK_INTAKE_MODE=standalone
YANDEX_SYNC_ENABLED=false
LOCK_BACKEND=none
```

Примените [миграции](docs/INTERNAL_TRACKER_POSTGRES_RUNBOOK.md) командой `npm run tracker:migrate`. Для встроенной консоли на локальной машине дополнительно выполните `npm --prefix web ci` и `npm run web:build`. Укажите в `.env` следующие параметры.

```env
OBSERVABILITY_ENABLED=true
OBSERVABILITY_HOST=127.0.0.1
OBSERVABILITY_PORT=9464
TASK_TRACKER_UI_ENABLED=true
TASK_TRACKER_UI_STATIC_DIR=web/dist/task-tracker-console/browser
TASK_TRACKER_HUMAN_AUTH_MODE=localhost
```

Этот вариант рассчитан на доверенную локальную машину. Для контейнера, обратного прокси или удалённого доступа см. [настройку авторизации](docs/OBSERVABILITY_RUNBOOK.md). Режим `localhost` нельзя открывать в сеть.

### Проверка запуска через .env

```bash
npm run preflight
```

Проверка не забирает задачу из очереди. По умолчанию она запускает тесты и линтер проекта. Задайте `PREFLIGHT_RUN_TARGET_COMMANDS=false`, если ещё не проверили эти команды. Оставьте `TRACKER_PREFLIGHT_ISSUE_KEY` и `GITLAB_PREFLIGHT_SOURCE_BRANCH` пустыми, если не планируете запись тестового комментария или создание MR.

После успешной проверки выполните `npm run dev`. При `WORKER_RUN_ONCE=false` воркер опрашивает очередь постоянно. Если включена консоль, откройте [очередь](http://127.0.0.1:9464/tasks). Значение `WORKER_RUN_ONCE=true` ограничивает работу одним циклом, после которого HTTP-сервер останавливается. **Даже один цикл может изменить код, сделать push и создать MR.**

## Возможности

| Задача | Как это работает |
| --- | --- |
| Уточнить постановку | В [обсуждениях](docs/CONSOLE_GUIDE.md) можно подготовить план, проверить его и создать задачу. Если исполнитель задаст вопрос, ответьте в карточке |
| Спланировать работу | [Project Manager](docs/ARCHITECTURE.md#project-manager-agent) анализирует проект, формирует цели и предлагает задачи. По умолчанию он выключен. Базовый уровень автономности — `proposal_only` |
| Распределить работу | [Командный режим](docs/VALIDATION_POLICY.md#командный-режим) делит задачу на части, запускает исполнителей в отдельных клонах и требует независимого ревью. [Конструктор агентов](docs/MANAGED_SETTINGS.md#конструктор-агентов) задаёт роли, модели, инструкции и разрешённые пути |
| Ограничить расход | [Бюджет агентов](docs/VALIDATION_POLICY.md#бюджет-агентов) проверяется между вызовами. В «AI-команде» видны расход токенов, активные задачи и решения |
| Проверить изменения | Воркер запускает [настроенные проверки](docs/VALIDATION_POLICY.md), включая [Visual QA](docs/VALIDATION_POLICY.md#visual-qa) и [пользовательские сценарии](docs/VALIDATION_POLICY.md#пользовательские-сценарии-qa), если они включены. В «Приёмке» видны также пропущенные проверки |
| Сохранить опыт | [Память репозитория](docs/MEMORY_LIFECYCLE.md) хранит проектные знания, утверждённые правила и похожие ошибки. Данные и права доступа к каталогу контролирует оператор |
| Работать из Telegram | [Telegram Assistant](docs/TELEGRAM_TASK_INTAKE.md) принимает заявки с подтверждением, показывает статус и передаёт вопросы. Для Business и Digital Twin отдельно проверьте доступ и правила хранения переписки |
| Следить за выполнением | [Наблюдаемость](docs/OBSERVABILITY_RUNBOOK.md) включает проверки доступности, метрики, события и уведомления. В «Операциях» доступны диагностика и действия по сбоям |

## Архитектура

```mermaid
flowchart TD
    A["Веб-консоль / Human API"] --> T["Internal Task Tracker"]
    B["Telegram Assistant"] --> T
    C["Yandex Tracker через bridge"] <--> T
    Y["Yandex Tracker (прямой режим)"] --> WY["WorkerOrchestrator / FleetOrchestrator"]
    T --> WI["InternalWorkerOrchestrator"]
    WI --> E["Codex CLI + Git checkout"]
    WY --> E
    E --> Q["Quality gates / fix loop"]
    Q --> G["GitLab: branch, MR, review"]
    G --> T
    G --> Y
    PM["Project Manager"] <--> T
    M["Repository memory"] -.-> E
    O["Observability / metrics / alerts"] -.-> WI
    O -.-> WY
```

[Архитектура](docs/ARCHITECTURE.md) описывает точки входа, модули и режимы исполнения. [Справочник параметров](docs/ENV_CONFIGURATION.md#маршрутизация-задач) поясняет выбор между реализацией, анализом и декомпозицией через `TASK_MODE`.

### Режимы источников задач

| Режим | Источник истины | Когда использовать |
| --- | --- | --- |
| `TASK_TRACKER_PROVIDER=yandex` | Задачи, статусы и структурированные комментарии Yandex Tracker | Уже работаете в Yandex и не хотите переносить задачи |
| `TASK_TRACKER_PROVIDER=internal` + `TASK_INTAKE_MODE=standalone` | Собственный трекер, обычно PostgreSQL | Хотите управлять задачами через встроенные API и UI |
| `TASK_INTAKE_MODE=yandex_integration` | Internal tracker, Yandex — источник/зеркало | Нужна внутренняя модель исполнения с Yandex-интеграцией |
| `TASK_INTAKE_MODE=hybrid` | Internal tracker и несколько источников intake | Совместная работа native и импортированных задач |
| `TASK_INTAKE_MODE=system_only` | Internal tracker | Постановка через сервисные интеграции |
| `TASK_INTAKE_MODE=ai_proposed` | Internal tracker с политикой предложений | Управляемое создание задач ИИ |

`YANDEX_SYNC_ENABLED=true` предназначен для `yandex_integration` или `hybrid`. Параметры конкретного режима — в [настройке окружения](docs/ENV_CONFIGURATION.md).

### Жизненный цикл внутренней задачи

Внутренняя задача с изменением кода обычно проходит через очередь, проверки, GitLab и приёмку.

```text
ready → claimed → analyzing → implementing → validating → review
                                                           ↓  MR слит
                                                 human_testing → done
```

Черновик можно отредактировать до отправки в очередь. При нехватке данных исполнитель запрашивает ответ (`awaiting_human`). Если нужны исправления по замечаниям в MR, воркер может вернуться к коду (`fixing_review`). По умолчанию внутренняя задача после слияния ожидает решения человека. В [приёмке](docs/OBSERVABILITY_RUNBOOK.md#ai-quality-center) сверьте критерии с проверками актуальной ревизии, примите результат или верните задачу на доработку с комментарием.

**[Приёмка до слияния](docs/VALIDATION_POLICY.md#приёмка-до-слияния)** включается для отдельных проектов внутреннего трекера. Воркер фиксирует план проверки до реализации и публикует Draft MR с результатами по каждому критерию. Для статического сайта можно открыть интерактивный предпросмотр в [консоли](docs/CONSOLE_GUIDE.md#приёмка-и-доработка). После одобрения воркер снимает Draft, слияние выполняется в GitLab. Задача завершается только после подтверждения слияния одобренной версии.

Перед обновлением PostgreSQL примените [миграции трекера](docs/INTERNAL_TRACKER_POSTGRES_RUNBOOK.md), включая `0017`. [Настройка в Managed](docs/MANAGED_SETTINGS.md) · [Переменные окружения](docs/ENV_CONFIGURATION.md) · [Профиль Fleet](docs/FLEET_OPERATIONAL_RUNBOOK.md).

В прямом режиме Yandex статусы и команды определяются [картой переходов](config/trackerStatusMap.example.json) и структурированными комментариями. Блокировки и восстановление описаны в [руководстве Fleet](docs/FLEET_OPERATIONAL_RUNBOOK.md).

## Веб-консоль

Нажмите **Поиск и переход** или `Ctrl+K` (`Cmd+K` на Mac), чтобы найти задачу по названию или ID либо открыть раздел. В меню и поиске видны только доступные вам разделы.

| Группа | Раздел | Что можно делать |
| --- | --- | --- |
| Работа | **Очередь задач** (`/tasks`) | Отфильтровать задачи, открыть карточку (`/tasks/:taskId`), проверить ход работы и ответить команде |
| Работа | **[AI-команда](docs/OBSERVABILITY_RUNBOOK.md#центр-управления)** (`/tasks/command-center`) | Следить за агентами и расходами, управлять выполнением и согласовывать правила памяти |
| Работа | **Новая задача** (`/tasks/new`) | Описать результат и критерии приёмки, сохранить черновик или поставить задачу в очередь |
| Работа | **[Приёмка](docs/OBSERVABILITY_RUNBOOK.md#ai-quality-center)** (AI Quality Center, `/tasks/quality`) | Сверить результат с критериями и проверками, принять задачу или вернуть на доработку |
| Планирование | **[Обсуждения](docs/OBSERVABILITY_RUNBOOK.md#ai-workspace)** (AI Workspace, `/tasks/workspace`) | Обсудить проект с Codex и превратить план в задачу. Доступно администратору при заданном `AI_WORKSPACE_DIR` |
| Планирование | **Цели проекта** (`/tasks/goals`) | Согласовать цель и посмотреть связанные задачи (`/tasks/goals/:goalId`) |
| Планирование | **Предложения** (`/tasks/proposals`) | Одобрить или отклонить предложения ИИ, перейти к задаче |
| Управление | **Операции** (`/tasks/operations`) | Проверить состояние исполнителей и очередей |
| Управление | **[Конструктор агентов](docs/MANAGED_SETTINGS.md#конструктор-агентов)** (`/tasks/agents`) | Настроить роли, модели, инструкции, бюджеты и доступ к файлам проекта |
| Управление | **[Настройки](docs/MANAGED_SETTINGS.md#порядок-добавления-проекта)** (`/tasks/settings`) | Подключить GitLab, добавить проекты и настроить общие параметры агентов и Telegram |

Для работы с задачами нужны внутренний трекер и настроенная авторизация. «Конструктор агентов» и «Настройки» доступны администратору в режиме Managed. Интерфейс на **Angular + PrimeNG** находится в `web/`. При локальной разработке Angular проксирует `/api` к Node.js HTTP-серверу.

[Как работать в консоли](docs/CONSOLE_GUIDE.md) · [Разработка интерфейса](web/README.md) · [Авторизация и API](docs/OBSERVABILITY_RUNBOOK.md)

## Основные команды

| Команда | Назначение |
| --- | --- |
| `npm ci` | Зависимости backend из lockfile |
| `npm run dev` / `npm start` | Запуск TypeScript с `.env` / запуск готового `dist/` с переменными процесса |
| `npm run preflight` | Проверка конфигурации и интеграций без обработки очереди |
| `npm run tracker:migrate` | Применить миграции PostgreSQL |
| `npm run typecheck` | Проверка типов backend |
| `npm test` | Vitest backend |
| `npm run test:postgres` | [Интеграционные тесты на отдельной БД](docs/POSTGRES_INTEGRATION_TESTS.md) |
| `npm run test:smoke` | Smoke-проверки task/Git workflow с mock integrations |
| `npm run build` | Сборка backend |
| `npm run verify:codex-cli` | Проверка CLI-контракта Codex |
| `npm run memory:validate` | Проверка данных repository memory |
| `npm --prefix web ci` | Установить зависимости Angular из отдельного lockfile |
| `npm run web:dev` | Запуск Angular dev server |
| `npm run web:typecheck` / `npm run web:test` | Типы и тесты Angular |
| `npm run web:build` / `npm run web:e2e` | Сборка UI и браузерные E2E-тесты |

Для проверки изменений в самом Worker используйте [инструкцию CI](docs/CI_RUNBOOK.md). Тесты GitHub Actions работают с тестовыми данными. Доступ к реальным GitLab, Tracker и Codex проверьте отдельно в своей среде.

## Безопасность и текущие ограничения

- Запускайте воркер в изолированной среде. [Раздельные переменные окружения процессов](docs/EXECUTION_ENVIRONMENT.md) ограничивают передачу секретов. Доступ к файлам, сети, процессам и каталогам хоста контролируйте отдельно.
- Опциональный [Telegram Digital Twin](docs/TELEGRAM_TASK_INTAKE.md) запрашивает только `read-only`, включая продолжение сеанса. Удалите прежний флаг полного доступа или задайте `false`. До включения изолируйте файлы, секреты и сеть.
- Храните `.env`, `.env.managed`, `auth.json`, резервные копии и журналы в закрытом хранилище. Для восстановления Managed нужны и [резервная копия БД](docs/INTERNAL_TRACKER_POSTGRES_RUNBOOK.md), и исходный ключ шифрования.
- В Managed Compose доступ открыт на `127.0.0.1:9464`. Обычный `compose.yaml` публикует порт `9464` на всех интерфейсах и использует демонстрационные реквизиты БД. Настройте сеть и авторизацию до запуска.
- Для `trusted_proxy` закройте прямой доступ к серверу и удаляйте клиентские заголовки идентификации на прокси. Перед подключением пользователей проверьте права на все доступные проекты.
- Состав проверок зависит от настроек проекта. Успешный MR сам по себе не подтверждает приёмку результата или развёртывание.

## Документация

[Каталог руководств](docs/README.md) объединяет инструкции для пользователей, администраторов и разработчиков. В нём отдельно собраны материалы по [запуску Docker](docs/LOCAL_DOCKER_RUN.md), [PowerShell](docs/WINDOWS_POWERSHELL_QUICKSTART.md), [авторизации Codex](docs/CODEX_AUTH_TROUBLESHOOTING.md) и [обновлению CLI](docs/CODEX_CLI_UPDATE_RUNBOOK.md).

## Область проекта и история

В `main` сохранено универсальное ядро AI-разработки. Эксперименты по поиску конкурентов Wildberries/Ozon вынесены в ветку [`archive/competitor-research-2026`](https://github.com/Absens/AI-Developer-Worker/tree/archive/competitor-research-2026), чтобы не связывать движок инженерных задач с конкретным маркетплейсным продуктом.

Новые функции желательно добавлять как отдельные доменные компоненты и интеграции, с явной политикой доступа, тестами и документированными эксплуатационными последствиями. Требования к изменениям кода — в [AGENTS.md](AGENTS.md).


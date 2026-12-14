# Наблюдаемость, API, метрики и уведомления

Воркер может запускать локальный HTTP-сервер для liveness/readiness, Prometheus-метрик, событий и человеческого API/Angular UI. По умолчанию observability **выключена**. Не публикуйте служебный интерфейс в Интернет без проверенной авторизации и reverse proxy.

## Быстрое включение

Для локального запуска начните с loopback-интерфейса:

```env
OBSERVABILITY_ENABLED=true
OBSERVABILITY_HOST=127.0.0.1
OBSERVABILITY_PORT=9464
METRICS_ENABLED=true
ALERTS_ENABLED=false
```

```bash
curl http://localhost:9464/healthz
curl http://localhost:9464/readyz
curl http://localhost:9464/metrics
```

При `WORKER_PREFLIGHT_ONLY=true` сервер не запускается; при `WORKER_RUN_ONCE=true` доступен лишь в течение одного цикла.

## HTTP endpoints

| Endpoint | Для чего |
| --- | --- |
| `/healthz` | Быстрая проверка «процесс жив»; без запросов в Tracker/GitLab/Codex |
| `/readyz` | Готовность: возвращает `503` до завершения проверок или при shutdown |
| `/metrics` | Метрики Prometheus при `METRICS_ENABLED=true` |
| `/tasks` | Angular-консоль (при включении UI и наличии собранных assets) |
| `/api` | JSON API для human workflow; требует авторизации |

Неизвестные пути возвращают `404`, неподдерживаемые HTTP-методы — `405`.

## Основная конфигурация

```env
OBSERVABILITY_ENABLED=false
OBSERVABILITY_HOST=127.0.0.1
OBSERVABILITY_PORT=9464
OBSERVABILITY_BASE_URL=http://localhost:9464
OBSERVABILITY_STRICT_STARTUP=true
OBSERVABILITY_REDACT_MAX_CHARS=4000
METRICS_ENABLED=true
METRICS_PATH=/metrics
HEALTH_PATH=/healthz
READY_PATH=/readyz
```

Консоль и API:

```env
TASK_TRACKER_UI_ENABLED=false
TASK_TRACKER_UI_PATH=/tasks
TASK_TRACKER_UI_API_PATH=/api
TASK_TRACKER_UI_ASSET_PATH=/tasks/assets
TASK_TRACKER_UI_STATIC_DIR=web/dist/task-tracker-console/browser
TASK_TRACKER_HUMAN_AUTH_MODE=trusted_proxy
TASK_TRACKER_TRUSTED_USER_HEADER=x-task-tracker-user
TASK_TRACKER_TRUSTED_ROLE_HEADER=x-task-tracker-role
TASK_TRACKER_AGENT_TOKEN=
TASK_TRACKER_SYSTEM_TOKEN=
```

Для `TASK_TRACKER_PROVIDER=internal` путь `/tasks` обслуживается из Angular bundle. Если assets отсутствуют, UI отдаёт `503`, но JSON API продолжает работать. `index.html` и SPA fallback не кэшируются, versioned JS/CSS получают immutable caching; отсутствующие assets возвращают `404`.

### Навигация и поиск

Группа **Работа** объединяет очередь, AI-команду, создание и приёмку задач. В группе **Планирование** можно обсудить проект, согласовать цели и предложения. В группе **Управление** доступны операции, конструктор агентов и настройки. Набор разделов зависит от ваших прав и конфигурации. На телефоне нажмите **Меню** в верхней панели.

1. Нажмите **Поиск и переход** (на телефоне — значок лупы), `Ctrl+K` или `Cmd+K` на Mac. Пустая строка показывает доступные разделы.
2. Введите название раздела, название задачи или её ID. Поиск задач охватывает все доступные проекты. Стрелками `↑` и `↓` выберите результат, нажмите `Enter`, чтобы открыть его, или `Esc`, чтобы закрыть поиск.
3. Для уточнения запроса выберите **Искать в очереди**. В очереди можно ограничить поиск репозиторием и задать дополнительные условия в меню **Фильтры**.

### Работа с очередью

- Задачи сгруппированы по статусам. Нажмите заголовок группы, чтобы свернуть или раскрыть её. Быстрый фильтр **Нужна реакция** показывает задачи с вопросом, ошибкой или блокировкой. **На приёмке** показывает задачи, ожидающие ручной проверки.
- Переключайтесь между **В работе** и **Завершены**, чтобы увидеть текущие и выполненные задачи. **Все** снимает только ограничение по статусу и сохраняет выбранный репозиторий. **Сбросить** очищает все фильтры и поисковый запрос.
- Выберите задачу в списке. На широком экране подробности появятся справа, на телефоне займут весь экран. Кнопка **К очереди** вернёт к списку с теми же фильтрами. Для отдельной страницы нажмите **Открыть карточку**.
- Нажмите **Создать задачу** в очереди, чтобы перенести выбранный репозиторий в форму. Введите название и описание. В поле **Критерии приёмки** записывайте по одному критерию на строку. Нажмите **В черновики**, чтобы продолжить позже, или **Поставить в очередь**, чтобы команда могла начать работу.

### API очереди

Интерфейс очереди передаёт `search` и фильтры в `GET /api/tasks`. Для следующей страницы передайте полученный `nextCursor` как `cursor` с теми же фильтрами. `GET /api/repository-directory` предоставляет имена и пути для отображения, включая проекты на паузе. `GET /api/project-catalog` используется для выбора проекта при создании задачи.

При редактировании черновика консоль передаёт `expectedStatus=new` и `expectedRevisionNumber` в `POST /api/tasks/<id>/revisions`. Для ручной приёмки доступен `POST /api/tasks/<id>/commands/accept-result` с `expectedStatus=human_testing`, номером проверенной ревизии `expectedRevisionNumber` и текстом `reason`. Ответ `409` означает, что перед повтором надо сверить актуальный статус и критерии приёмки.

### Локальная разработка

```bash
npm --prefix web ci
npm run web:dev
```

Angular dev server: `http://127.0.0.1:4200/tasks`, прокси `/api` → backend `http://127.0.0.1:9464`. Production-сборка:

```bash
npm run web:typecheck
npm run web:test
npm run web:build
npm run web:e2e
```

Docker-образ собирает Angular и задаёт `TASK_TRACKER_UI_STATIC_DIR=/workspace/web/dist/task-tracker-console/browser`.

**Авторизация:** Angular не сохраняет bearer tokens. Для локальной отладки допустим ограниченный localhost mode; для удалённого доступа — защищённый reverse proxy, который удаляет входящие от клиента служебные заголовки и самостоятельно добавляет проверенные идентификатор/роль, либо подставляет разрешённый `Authorization`. Роль, показанная в UI, **не заменяет backend access control**. Не допускайте прямого доступа к HTTP API с поддельными `x-task-tracker-*` заголовками.

## События

```env
OBSERVABILITY_EVENT_STORE=memory
OBSERVABILITY_EVENT_RETENTION=1000
# OBSERVABILITY_EVENT_STORE=file
# OBSERVABILITY_EVENT_STORE_FILE=/workspace/ai-developer-events/events.jsonl
```

Для file store используется ограниченный JSONL snapshot, который загружается при старте. Ошибки сохранения учитываются в `ai_developer_observability_dropped_events_total`, но не останавливают обработку задач.

Task timeline во внутреннем трекере — детальный аудит задачи. Observability event store — сводная телеметрия fleet. При изменении событий синхронизируйте [lifecycleMapping.ts](../src/observability/lifecycleMapping.ts), чтобы совпадали task ID, worker, repository, lease, переходы и категории ошибок.

## Уведомления и алерты

```env
ALERTS_ENABLED=false
ALERT_CHANNELS=webhook
ALERT_WEBHOOK_URL=https://alerts.example.test/webhook
ALERT_MIN_SEVERITY=warning
ALERT_DEDUP_WINDOW_SECONDS=900
ALERT_QUEUE_BLOCKED_CYCLES=3
ALERT_CODEX_TIMEOUT_WINDOW_SECONDS=3600
ALERT_CODEX_TIMEOUT_THRESHOLD=3
ALERT_VALIDATION_FAILURE_WINDOW_SECONDS=3600
ALERT_VALIDATION_FAILURE_THRESHOLD=3
```

Доступные каналы: `webhook`, `slack` (`SLACK_WEBHOOK_URL`), `telegram` (`TELEGRAM_BOT_TOKEN` и `TELEGRAM_CHAT_ID`). Канал однонаправленных alerts **отличается** от Telegram Assistant, которому нужен отдельный `TELEGRAM_ASSISTANT_BOT_TOKEN` и права на операции с задачами.

## Fleet YAML

```yaml
observability:
  enabled: true
  host: 0.0.0.0
  port: 9464
  baseUrl: http://worker-1.internal:9464
  strictStartup: true
  metrics:
    enabled: true
    path: /metrics
  health:
    path: /healthz
    readinessPath: /readyz
alerts:
  enabled: true
  minSeverity: warning
  channels:
    - type: webhook
      urlEnv: ALERT_WEBHOOK_URL
```

Адрес `0.0.0.0` в примере допустим только внутри защищённой сети/прокси, не как публичный сервис.

## Prometheus

Пример scrape:

```yaml
scrape_configs:
  - job_name: ai-developer
    static_configs:
      - targets: [worker-1:9464, worker-2:9464]
```

Полезные метрики:

- `ai_developer_worker_state`, `ai_developer_active_task`, `ai_developer_tasks_total`;
- `ai_developer_task_duration_seconds_bucket`, `ai_developer_codex_duration_seconds_bucket`;
- `ai_developer_validation_gate_failures_total`, `ai_developer_queue_depth`, `ai_developer_alerts_total`;
- `ai_developer_task_tracker_queue_depth`, `ai_developer_task_tracker_claim_latency_seconds_bucket`;
- `ai_developer_task_tracker_lease_conflicts_total`, `ai_developer_task_tracker_sync_lag_seconds`;
- `ai_developer_task_tracker_cleanup_deleted_total`, `ai_developer_task_tracker_proposals`.

Telegram-метрики (без текста сообщений и ключей задач в labels): `telegram_updates_received_total`, `telegram_updates_processed_total{outcome}`, `telegram_messages_sent_total{outcome}`, `telegram_intents_total{intent,outcome}`, `telegram_codex_turns_total{intent,outcome}`, `telegram_pending_actions_total{state}`, `telegram_rate_limited_total{direction}`, `telegram_processing_duration_seconds{intent}`, `telegram_queued_messages_total{outcome}`, `telegram_notification_delivery_total{outcome}` и `telegram_polling_lease_skipped_total`.

Для здоровья Bot API следите за `telegram_updates_processed_total{outcome="failure"}` и `telegram_rate_limited_total`; для зависших подтверждений — `telegram_pending_actions_total{state="pending"}`. `direction="inbound"` относится к getUpdates/webhook и пользовательским лимитам, `outbound` — к sendMessage/callback retry-after.

Не добавляйте в метрики/labels имена задач, команды, локальные пути, тексты логов и секреты.

## Docker и проверки доступности

Пример Compose-фрагмента:

```yaml
ports:
  - "9464:9464"
environment:
  OBSERVABILITY_ENABLED: "true"
  OBSERVABILITY_HOST: "0.0.0.0"
  OBSERVABILITY_PORT: "9464"
  METRICS_ENABLED: "true"
```

Для Kubernetes liveness: `GET /healthz`; readiness: `GET /readyz` на порту `9464`.

## Telegram Assistant: эксплуатация и безопасность

Preflight проверяет `TELEGRAM_ASSISTANT_ENABLED`, token, совместимость с internal tracker, HTTPS base URL для webhook и доступность route. Предупреждает об пустых allowlists, отсутствии ролей записи, `groupMode=all_messages`, небезопасном Business/Profile auto-reply и неправильной конфигурации Q&A.

- Chat/user allowlist разрешает чтение, действия на запись требуют отдельных developer/operator/admin user IDs и подтверждения.
- Ссылки на сообщения, pending actions и subscriptions хранятся в течение `TELEGRAM_CONVERSATION_RETENTION_DAYS` и очищаются по расписанию.
- Доступ к внутренним данным из Business chats возможен только при согласии владельца, `can_reply`, правилах чтения и Q&A.
- `TELEGRAM_PROFILE_AUTOMATION_REQUIRE_OWNER_APPROVAL=true` — рекомендуемая политика для реального окружения.
- `TELEGRAM_DIGITAL_TWIN_*` создаёт долговременные Codex-сессии; заранее определите согласие, persona version, reset policy, параметры шифрования и `TELEGRAM_DIGITAL_TWIN_REDACTED_RETENTION_DAYS` / `TELEGRAM_DIGITAL_TWIN_FULL_TEXT_RETENTION_DAYS`.
- События задач (`ready`, `claimed`, `awaiting_human`, MR, failed, done) возвращаются подписчикам без сырых логов. Ответ в активном Telegram prompt соотносится с конкретным вопросом задачи и при необходимости требует `TELEGRAM_CONFIRM_WRITE_ACTIONS=true`.

### Диагностика ежедневной сводки

Проверьте [настройки AI CTO](TELEGRAM_TASK_INTAKE.md), часовой пояс и доступность личного диалога командой `/cto`. Для защиты от повторов между воркерами используйте общую PostgreSQL с одинаковой конфигурацией проектов. Ключ `cto-daily:<adminId>` отделён от позиции polling. В `telegram_assistant_offsets` хранится местная дата последней доставки в формате YYYYMMDD. В режиме memory отметка теряется при перезапуске.

При ошибке отправки в журнале появляется `Daily CTO report failed`. Воркер повторит попытку в следующую минуту, сохранив текст в памяти на текущий день. Если Telegram принял сообщение и запись даты прервалась, работающий процесс повторяет запись. При сбое процесса в этот момент или потере подтверждения Telegram возможен дубль.

Документация Telegram Bot API: [getUpdates](https://core.telegram.org/bots/api#getupdates), [setWebhook](https://core.telegram.org/bots/api#setwebhook), [sendMessage](https://core.telegram.org/bots/api#sendmessage), [answerCallbackQuery](https://core.telegram.org/bots/api#answercallbackquery), [privacy mode](https://core.telegram.org/bots/features#privacy-mode), [Business users](https://core.telegram.org/bots/features#business-users).

## Отключение

```env
ALERTS_ENABLED=false
OBSERVABILITY_ENABLED=false
```

Если human API/UI настроен отдельно, изменение `OBSERVABILITY_ENABLED` может быть недостаточным для его отключения: проверьте `TASK_TRACKER_UI_ENABLED` и reverse proxy. При отключении HTTP-сервера не удаляйте данные PostgreSQL или историю задач.


## Центр управления

Откройте **AI-команда** в существующей веб-консоли по адресу `/tasks/command-center`. Нужны включённые internal tracker и human API. При изменении базового пути консоли замените префикс `/tasks`. Новых переменных и миграций БД нет. Обновите API, воркеры и статический Angular bundle вместе.

### Работа и события

Панель опрашивает `GET /api/command-center?days=7&repository=...` каждые 15 секунд в видимой вкладке. Можно отключить опрос и обновлять вручную. Статусы относятся к текущему моменту. Агент виден между событиями `agent_started` и `agent_usage` при действующей аренде задачи. У старых воркеров могут отсутствовать события запуска. На этапе обычных тестов у занятого воркера может не быть активных вызовов Codex.

В выборку входят до 500 последних обновлённых задач выбранного проекта или всех проектов. Период 1, 7 или 30 суток применяется к событиям, расходу и решениям. На экран выводятся до 60 последних событий и 60 решений. Для подробностей откройте задачу по ссылке. В PostgreSQL данные панели собираются отдельным запросом без загрузки полных карточек и вложений.

### Права и вмешательство

- Пользователь с правами просмотра видит работу, аналитику и решения.
- Оператор может поменять приоритет готовой задачи, добавить комментарий с инструкцией, поставить задачу на паузу, отменить её или повторить после ошибки. Инструкция попадёт в следующий формируемый контекст с комментариями. Текущий процесс её не читает.
- Для активной задачи запрос паузы или остановки привязан к действующей аренде. Воркер проверяет запрос между этапами, между группами специалистов и перед push. Дождитесь статуса `blocked` или `cancelled`. Уже начатый процесс не прерывается. Запрос после последней проверки может опоздать. Исправление опубликованного MR в состоянии `fixing_review` управляется штатным процессом ревью.
- Пауза оставляет изменения в рабочем каталоге. При продолжении воркер может повторно использовать ветку. После отмены проверьте состояние checkout до новой задачи. При недоступном исполнителе используйте процедуру восстановления из [руководства PostgreSQL](INTERNAL_TRACKER_POSTGRES_RUNBOOK.md).
- Администратор выбирает проект и на вкладке «Память» утверждает, отклоняет или отзывает правила из `learning.json`. Изменения общие с Telegram, для аудита сохраняется хеш идентификатора администратора. См. [жизненный цикл памяти](MEMORY_LIFECYCLE.md).

### Аналитика

Переключайте группировку по проектам, агентам, моделям и задачам. Завершение вызова означает успешное завершение процесса без запроса уточнения. Качество результата оценивайте по проверкам и ревью задачи. Счётчик исправлений отражает вызовы этапа `review_fix`. При неполных данных о расходе известна только нижняя граница.

Для оценки в USD введите три ставки за миллион токенов для каждой модели. Обычный ввод считается за вычетом кэшированного. Ставки хранятся в памяти открытой страницы и не передаются серверу. Если хотя бы для одного вызова группы нет ставки или расхода, общая оценка недоступна. Для `CLI default` проверьте, что фактическая модель в выбранном периоде не менялась.

## AI Workspace

Откройте **Планирование → Обсуждения** (`/tasks/workspace`). Чат доступен администратору при включённых internal tracker, human API и авторизованном Codex CLI. По умолчанию выключен. Для включения задайте `AI_WORKSPACE_DIR=/ai-dialogues` в окружении Compose (.env или .env.managed при запуске с --env-file). В обеих конфигурациях по этому пути подключён отдельный том. Вне Docker укажите приватный доступный для записи каталог вне checkout и статических файлов. Обновите API и Angular вместе. Миграций БД нет.

- Используйте один экземпляр API на каталог. Данные записываются локально в JSON без шифрования, с разделением по проекту и идентификатору пользователя. Общий системный токен означает общую историю. Для раздельных историй используйте индивидуальные учётные записи за доверенным прокси, удаляющим поддельные заголовки. Ограничьте доступ к тому и резервным копиям. Отключение переменной не стирает историю.
- Работайте только с доверенными администраторами и изолированными checkout. Codex читает текущее рабочее дерево проекта, включая возможные незавершённые правки. Режим read-only ограничивает запись, но сам по себе не обеспечивает изоляцию секретов и других проектов. Запросы к Codex оплачиваются отдельно от бюджета исполнительной задачи. Используется общая модель Codex установки или модель по умолчанию CLI.
- Выберите проект, задайте вопрос до 6000 символов. Можно прикрепить один текстовый файл UTF-8 до 24 000 символов либо PNG/JPEG до 650 КБ. Не отправляйте секреты. Содержимое файла передаётся только для текущего ответа, в истории приложения остаётся имя. Ответ может содержать цитаты из файла. В проекте доступно до 30 диалогов по 30 ответов. Модель получает последние шесть пар сообщений с сокращением предыдущих ответов.
- `POST /api/workspace` для send передаёт события NDJSON по мере появления сообщений Codex CLI и в конце сохранённый ответ. Это поток сообщений, без гарантии посимвольного вывода. Отключите буферизацию прокси и предусмотрите таймаут более 180 секунд. После потери соединения обновите историю перед повтором. Для оценки расходов раскройте счётчик токенов, заполните тарифы модели на ввод, кэш и вывод. Тарифы действуют в открытой странице. При отсутствии статистики точная сумма не показывается.
- Нажмите **Подготовить задачу**. Проверьте проект и исправьте описание из последнего ответа Codex. Кнопка **Утвердить и поставить в очередь** создаст задачу в статусе `ready` с заголовком из первого вопроса и утверждённым описанием. Вложения останутся вне задачи.
- Один диалог связан с одной задачей. Новые сообщения и удаление диалога не меняют её. Состояние задачи и активные агенты обновляются каждые пять секунд. Откройте **Отчёт о качестве и приёмка**, чтобы [проверить результат или запросить доработку](#ai-quality-center). На этапе `human_testing` принять результат можно и в чате. Введите итог проверки ревизии и нажмите **Принять результат и завершить**.

## AI Quality Center

Откройте **Работа → Приёмка** (`/tasks/quality`). К отчёту конкретной задачи ведут ссылки **Отчёт о качестве** в её карточке и **Отчёт о качестве и приёмка** в обсуждении. Если базовый путь консоли изменён, замените `/tasks`.

Обновите воркеры, API и Angular вместе. Нужны внутренний трекер и human API. Изменений схемы БД и новых обязательных переменных нет. Чат можно оставить выключенным.

**Как читать отчёт**

1. Выберите проект. В списке до 100 недавно обновлённых задач, в начале — задачи на ручной проверке. Уточните **Статус задачи** или нажмите карточку результата, например **Нужно проверить**. Повторное нажатие снимает фильтр по результату. Для более старых задач доступен прямой путь `/tasks/quality/<id>`.
2. Вверху показаны итог, критерии, риск и основания оценки. «К приёмке» требует статуса `human_testing`, успешных обязательных проверок, полного ревью без замечаний и совпадения версии задачи, прогона и исходного SHA слитого GitLab MR. Предупреждения, факторы риска, отсутствие полного ревью или данных о SHA требуют ручной проверки. Для старых задач без данных не создаются фиктивные результаты. «Принято» отражает факт завершения задачи.
3. Автоматические проверки показывают результаты команд и настроенных браузерных сценариев. Пропущенные этапы отмечены отдельно. Ошибка может прервать прогон до последующих этапов. Для [независимого ревью](VALIDATION_POLICY.md#независимое-ревью-перед-отправкой-в-gitlab) включите `INDEPENDENT_REVIEWER_ENABLED=true` или переключатель в Managed. В командном режиме ревью обязательно. Один сеанс Codex проверяет шесть направлений. Сканирование зависимостей, SAST, Visual QA и функциональные сценарии настраиваются отдельно.
4. Риск — ориентир по собранным данным. Блокирующие результаты дают высокий риск. При нехватке подтверждений оценка может отсутствовать. Замечания и факторы риска дают средний риск при наличии основных подтверждений. Низкий риск означает отсутствие обнаруженных препятствий в проверенном объёме. Пропуск необязательной команды допустим. Интервал от создания до обновления включает ожидание. Расходы рассчитываются по зарегистрированным вызовам задачи, включая исправления, при вводе всех тарифов в USD за миллион токенов. Отсутствие статистики по вызову исключает итоговую цену. Тарифы не отправляются на сервер.
5. Ссылка на MR в GitLab находится вверху отчёта. Раскройте **Технические подробности**, чтобы увидеть предыдущие проверки и заключения. Для расследования используйте события `independent_review`, `quality_fix_started`, `quality_review_failed`, `quality_published`, `human_testing_started` и `rework_requested`. Событие публикации связывает номер ревизии, идентификатор прогона и коммит. При синхронизации с GitLab сравнивается SHA исходной ветки MR, включая squash-слияния.

**Решение человека**

- Просмотр доступен начиная с viewer. Для решения нужны права developer или выше. Выберите **Принять результат** или **На доработку**, напишите итог проверки или список исправлений и нажмите **Подтвердить приёмку** или **Подтвердить доработку**. Токен агента не позволяет принять решение от имени человека. Вход администратора по системному токену остаётся доступен.
- После слияния MR в GitLab задача переходит в `human_testing`. Приёмка завершает задачу без дополнительных действий с GitLab или развёртыванием. Подтверждённое расхождение коммитов, устаревшие проверки и блокирующие результаты запрещают приёмку в том числе из чата и карточки. Для старой задачи без свидетельств возможна ручная приёмка после самостоятельной проверки.
- «На доработку» сохраняет комментарий, создаёт следующую ревизию и возвращает ту же задачу в `ready`. Воркер читает замечания, заново анализирует задачу и начинает работу в ветке с суффиксом `-rework-N`. Слитый MR и история прошлых попыток сохраняются. Повторный запуск расходует собственный бюджет. При конфликте обновите отчёт и проверьте актуальную ревизию.
- API списка и отчёта — `GET /api/quality?repository=<id>`, `GET /api/quality/<taskId>`. Для решений отправьте JSON с полями `reason` (1–4000 символов), `expectedRevisionNumber` и `expectedUpdatedAt` на `POST /api/quality/<taskId>/accept` или `POST /api/quality/<taskId>/rework`. Устаревший снимок возвращает HTTP 409.
